/-!
ENSIP-28 account verification as a decision procedure.

Cryptography is abstract: `Env` says which accounts have code, what their
ERC-1271 call returns and what `ecrecover` yields. Every theorem about `verify`
holds for any such environment. `Env.ideal` is the instance used for the
conformance vectors, where a signature records who signed which message.
-/
namespace Ether8.Ensip28

/-- The "two years" window, taken as 730 days. -/
def twoYears : Nat := 730 * 86400

/-- The EIP-712 message together with the domain chain id: all that a digest binds. -/
structure Consent (Addr Node : Type) where
  domainChainId : Nat
  node : Node
  accountChainId : Nat
  account : Addr
  expiresAt : Nat
  deriving DecidableEq, Repr

/-- What the verifier takes from the lookup rather than from the proof record. -/
structure Context (Node : Type) where
  recordsChainId : Nat
  node : Node
  accountChainId : Nat
  now : Nat

/-- The proof data record of one listed account. An unset data record reads as
empty bytes, so "absent" and "empty" are one case. `malformed` is anything but
the canonical encoding of `(uint256, bytes)`. -/
inductive Record (Sig : Type) where
  | absent
  | malformed
  | proof (expiresAt : Nat) (signature : Sig)

/-- Result of calling `isValidSignature`. -/
inductive CallResult where
  | magic
  | other
  | reverted
  deriving DecidableEq, Repr

structure Env (Addr Node Sig : Type) where
  isEmptySig : Sig → Bool
  hasCode : Nat → Addr → Bool
  isValidSignature : Nat → Addr → Consent Addr Node → Sig → CallResult
  /-- `none` is the zero address that `ecrecover` returns on failure. -/
  recover : Consent Addr Node → Sig → Option Addr
  zero : Addr

inductive Reason where
  | noRecord
  | malformedRecord
  | zeroExpiry
  | emptySignature
  | expired
  | expiryTooFar
  | erc1271Reverted
  | erc1271Rejected
  | signatureMismatch
  deriving DecidableEq, Repr

inductive Verdict where
  | accept
  | reject (r : Reason)
  deriving DecidableEq, Repr

variable {Addr Node Sig : Type} [DecidableEq Addr]

def consentFor (ctx : Context Node) (account : Addr) (expiresAt : Nat) : Consent Addr Node :=
  ⟨ctx.recordsChainId, ctx.node, ctx.accountChainId, account, expiresAt⟩

/-- ERC-1271 if the account has code, otherwise `ecrecover`. Never both. -/
def checkSignature (env : Env Addr Node Sig) (chain : Nat) (account : Addr)
    (msg : Consent Addr Node) (sig : Sig) : Verdict :=
  if env.hasCode chain account then
    match env.isValidSignature chain account msg sig with
    | .magic => .accept
    | .other => .reject .erc1271Rejected
    | .reverted => .reject .erc1271Reverted
  else
    match env.recover msg sig with
    | some a => if a = account ∧ a ≠ env.zero then .accept else .reject .signatureMismatch
    | none => .reject .signatureMismatch

def verify (env : Env Addr Node Sig) (ctx : Context Node) (account : Addr) :
    Record Sig → Verdict
  | .absent => .reject .noRecord
  | .malformed => .reject .malformedRecord
  | .proof exp sig =>
    if exp = 0 then .reject .zeroExpiry
    else if env.isEmptySig sig then .reject .emptySignature
    else if exp ≤ ctx.now then .reject .expired
    else if ctx.now + twoYears < exp then .reject .expiryTooFar
    else checkSignature env ctx.accountChainId account (consentFor ctx account exp) sig

/-- Every listed account, in listing order. -/
def verifyAll (env : Env Addr Node Sig) (ctx : Context Node)
    (listing : List (Addr × Record Sig)) : List Verdict :=
  listing.map fun e => verify env ctx e.1 e.2

/-- An accepted account has a decodable proof inside the validity window. -/
theorem accept_window {env : Env Addr Node Sig} {ctx account rec}
    (h : verify env ctx account rec = .accept) :
    ∃ exp sig, rec = .proof exp sig ∧ exp ≠ 0 ∧ env.isEmptySig sig = false ∧
      ctx.now < exp ∧ exp ≤ ctx.now + twoYears ∧
      checkSignature env ctx.accountChainId account (consentFor ctx account exp) sig = .accept := by
  cases rec with
  | absent => simp [verify] at h
  | malformed => simp [verify] at h
  | proof exp sig =>
    simp only [verify] at h
    split at h
    · cases h
    split at h
    · cases h
    split at h
    · cases h
    split at h
    · cases h
    exact ⟨exp, sig, rfl, by assumption, by simp_all, by omega, by omega, h⟩

/-- Conversely, those conditions are sufficient. -/
theorem accept_of_window {env : Env Addr Node Sig} {ctx account exp sig}
    (h0 : exp ≠ 0) (he : env.isEmptySig sig = false) (h1 : ctx.now < exp)
    (h2 : exp ≤ ctx.now + twoYears)
    (hs : checkSignature env ctx.accountChainId account (consentFor ctx account exp) sig = .accept) :
    verify env ctx account (.proof exp sig) = .accept := by
  simp [verify, h0, he, hs, show ¬ exp ≤ ctx.now by omega,
    show ¬ ctx.now + twoYears < exp by omega]

/-- An account with code is never judged by `ecrecover`. -/
theorem code_ignores_recover (env : Env Addr Node Sig) (r : Consent Addr Node → Sig → Option Addr)
    (ctx account rec) (h : env.hasCode ctx.accountChainId account = true) :
    verify { env with recover := r } ctx account rec = verify env ctx account rec := by
  cases rec <;> simp [verify, checkSignature, h]

/-- The zero address is never verified by `ecrecover`. -/
theorem zero_never_recovered (env : Env Addr Node Sig) (chain msg sig)
    (h : env.hasCode chain env.zero = false) :
    checkSignature env chain env.zero msg sig ≠ .accept := by
  simp only [checkSignature, h]
  cases env.recover msg sig with
  | none => simp
  | some a => by_cases ha : a = env.zero <;> simp [ha]

/-- Each result depends only on its own entry, whatever else is listed. -/
theorem verifyAll_independent (env : Env Addr Node Sig) (ctx)
    (pre post : List (Addr × Record Sig)) (e : Addr × Record Sig) :
    verifyAll env ctx (pre ++ e :: post) =
      verifyAll env ctx pre ++ verify env ctx e.1 e.2 :: verifyAll env ctx post := by
  simp [verifyAll]

/-! ### The ideal environment used for conformance vectors -/

inductive IdealSig (Addr Node : Type) where
  | empty
  /-- Bytes that recover to nothing. -/
  | garbage
  | signed (signer : Addr) (msg : Consent Addr Node)
  deriving DecidableEq

/-- Behaviour of a mock account with code. -/
inductive Wallet (Addr : Type) where
  /-- Returns the magic value iff the signature is `owner`'s over the queried digest. -/
  | owner (owner : Addr)
  | alwaysMagic
  /-- The magic word followed by more return data. -/
  | magicLong
  | wrongValue
  | returnsNothing
  | reverts
  deriving DecidableEq

variable [DecidableEq Node]

def Env.ideal (zero : Addr) (code : Nat → Addr → Option (Wallet Addr)) :
    Env Addr Node (IdealSig Addr Node) where
  zero := zero
  isEmptySig s := s = .empty
  hasCode c a := (code c a).isSome
  isValidSignature c a msg sig :=
    match code c a with
    | some (.owner o) => if sig = .signed o msg then .magic else .other
    | some .alwaysMagic => .magic
    | some .magicLong => .magic
    | some .wrongValue => .other
    | some .returnsNothing => .other
    | some .reverts => .reverted
    | none => .reverted
  recover msg sig :=
    match sig with
    | .signed s m => if m = msg then some s else none
    | _ => none

/-- No replay: an accepted EOA proof was signed by the account over exactly the
consent rebuilt from this lookup, so a proof copied to another name, chain,
account, deployment or expiry fails. Assumes unforgeable signatures and
collision-free digests, as `Env.ideal` does. -/
theorem eoa_no_replay {zero : Addr} {code} {ctx : Context Node} {account : Addr} {exp sig}
    (hc : code ctx.accountChainId account = none)
    (h : verify (Env.ideal zero code) ctx account (.proof exp sig) = .accept) :
    sig = .signed account (consentFor ctx account exp) := by
  obtain ⟨e, s, heq, _, _, _, _, hs⟩ := accept_window h
  cases heq
  simp only [checkSignature, Env.ideal, hc, Option.isSome_none] at hs
  cases sig with
  | empty => simp at hs
  | garbage => simp at hs
  | signed signer m =>
    by_cases hm : m = consentFor ctx account exp
    · by_cases hsa : signer = account
      · rw [hsa, hm]
      · simp [hm, hsa] at hs
    · simp [hm] at hs

end Ether8.Ensip28

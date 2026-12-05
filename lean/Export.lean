import Ether8
import Lean.Data.Json
/-!
Writes the ENSIP-28 vector spec and the round-robin traces. Both are computed by
the definitions the theorems are about; each ENSIP-28 result is also checked
against the intent stated for its case.
-/
open Lean (Json)
open Ether8.Ensip28

namespace Export

def recordsChain : Nat := 11155111
def now : Nat := 1800000000
def listingName : String := "agent.ether8.eth"
def horizon : Nat := now + 86400

/-- Test actors: an index into the standard test mnemonic, or a fixed address. -/
def mnemonic : String := "test test test test test test test test test test test junk"
def keys : List (String × Nat) := [("alice", 0), ("bob", 1), ("carol", 2), ("dora", 3)]
def contracts : List (String × String) :=
  [("walletA", "0x00000000000000000000000000000000000e8a01"),
   ("walletB", "0x00000000000000000000000000000000000e8a02")]
def zeroAddress : String := "0x0000000000000000000000000000000000000000"

abbrev Msg := Consent String String

/-- A signature as the signing script must produce it. -/
inductive SigSpec where
  | raw (hex : String)
  | signed (signer : String) (msg : Msg)
  /-- A good signature with `v` written as 0 or 1, which `ecrecover` rejects. -/
  | lowV (signer : String) (msg : Msg)
  /-- A good signature with `s` in the upper half, which `ecrecover` accepts. -/
  | highS (signer : String) (msg : Msg)

def SigSpec.ideal : SigSpec → IdealSig String String
  | .raw "0x" => .empty
  | .raw _ => .garbage
  | .signed s m => .signed s m
  | .lowV _ _ => .garbage
  | .highS s m => .signed s m

inductive RecordSpec where
  | absent
  | malformed (hex : String)
  | proof (expiresAt : Nat) (sig : SigSpec)
  /-- A good proof followed by extra zero bytes. -/
  | padded (expiresAt : Nat) (sig : SigSpec) (extra : Nat)

def RecordSpec.ideal : RecordSpec → Record (IdealSig String String)
  | .absent => .absent
  | .malformed _ => .malformed
  | .proof e s => .proof e s.ideal
  | .padded _ _ _ => .malformed

structure Entry where
  account : String
  code : Option (Wallet String) := none
  record : RecordSpec
  /-- `none` means verified. -/
  expect : Option Reason := none

structure Case where
  id : String
  accountChainId : Nat := recordsChain
  accounts : List Entry

def msg (account : String) (expiresAt : Nat := horizon) (accountChainId : Nat := recordsChain)
    (node : String := listingName) (domainChainId : Nat := recordsChain) : Msg :=
  ⟨domainChainId, node, accountChainId, account, expiresAt⟩

def good (account : String) (signer : String := account) (expiresAt : Nat := horizon) :
    RecordSpec :=
  .proof expiresAt (.signed signer (msg account expiresAt))

/-- A single account whose signed message differs from the rebuilt one. -/
def replay (id : String) (m : Msg) : Case :=
  { id, accounts := [{ account := "alice", record := .proof horizon (.signed "alice" m),
                       expect := some .signatureMismatch }] }

def one (id : String) (e : Entry) : Case := { id, accounts := [e] }

def zeroes65 : String := "0x" ++ String.ofList (List.replicate 130 '0')

def cases : List Case :=
  [ one "eoa_valid" { account := "alice", record := good "alice" },
    { id := "eoa_valid_other_account_chain", accountChainId := 8453,
      accounts := [{ account := "alice",
                     record := .proof horizon (.signed "alice" (msg "alice" horizon 8453)) }] },
    one "eoa_wrong_signer"
      { account := "alice", record := good "alice" "bob", expect := some .signatureMismatch },
    replay "replay_other_name" (msg "alice" (node := "other.ether8.eth")),
    replay "replay_other_account_chain" (msg "alice" (accountChainId := 1)),
    replay "replay_other_account" (msg "bob"),
    replay "replay_other_deployment" (msg "alice" (domainChainId := 1)),
    replay "expiry_differs_from_signed" (msg "alice" (horizon + 1)),
    one "no_record" { account := "alice", record := .absent, expect := some .noRecord },
    one "malformed_record"
      { account := "alice",
        record := .malformed "0x0000000000000000000000000000000000000000000000000000000000000001",
        expect := some .malformedRecord },
    one "zero_expiry"
      { account := "alice", record := good "alice" (expiresAt := 0), expect := some .zeroExpiry },
    one "empty_signature"
      { account := "alice", record := .proof horizon (.raw "0x"), expect := some .emptySignature },
    one "empty_signature_permissive_wallet"
      { account := "walletA", code := some .alwaysMagic, record := .proof horizon (.raw "0x"),
        expect := some .emptySignature },
    one "expired_exactly_now"
      { account := "alice", record := good "alice" (expiresAt := now), expect := some .expired },
    one "expired_past"
      { account := "alice", record := good "alice" (expiresAt := now - 1),
        expect := some .expired },
    one "valid_for_one_more_second"
      { account := "alice", record := good "alice" (expiresAt := now + 1) },
    one "exactly_two_years"
      { account := "alice", record := good "alice" (expiresAt := now + twoYears) },
    one "two_years_and_one_second"
      { account := "alice", record := good "alice" (expiresAt := now + twoYears + 1),
        expect := some .expiryTooFar },
    one "max_uint256_expiry"
      { account := "alice", record := good "alice" (expiresAt := 2 ^ 256 - 1),
        expect := some .expiryTooFar },
    one "zeroed_signature"
      { account := "alice", record := .proof horizon (.raw zeroes65),
        expect := some .signatureMismatch },
    one "short_signature"
      { account := "alice", record := .proof horizon (.raw "0x1234"),
        expect := some .signatureMismatch },
    one "zero_address_listed"
      { account := "zero", record := .proof horizon (.raw zeroes65),
        expect := some .signatureMismatch },
    one "erc1271_owner_valid"
      { account := "walletA", code := some (.owner "alice"), record := good "walletA" "alice" },
    one "erc1271_wrong_owner"
      { account := "walletA", code := some (.owner "alice"), record := good "walletA" "bob",
        expect := some .erc1271Rejected },
    one "erc1271_consent_for_sibling_wallet"
      { account := "walletB", code := some (.owner "alice"), record := good "walletA" "alice",
        expect := some .erc1271Rejected },
    one "erc1271_accepts_any_bytes"
      { account := "walletA", code := some .alwaysMagic, record := .proof horizon (.raw "0x1234") },
    one "erc1271_wrong_value"
      { account := "walletA", code := some .wrongValue, record := good "walletA" "alice",
        expect := some .erc1271Rejected },
    one "erc1271_returns_nothing"
      { account := "walletA", code := some .returnsNothing, record := good "walletA" "alice",
        expect := some .erc1271Rejected },
    one "erc1271_reverts"
      { account := "walletA", code := some .reverts, record := good "walletA" "alice",
        expect := some .erc1271Reverted },
    -- an EIP-7702 account has code, so its own key's signature is not enough
    one "delegated_eoa_without_erc1271"
      { account := "dora", code := some .reverts, record := good "dora",
        expect := some .erc1271Reverted },
    one "delegated_eoa_with_erc1271"
      { account := "dora", code := some (.owner "dora"), record := good "dora" },
    one "v_zero_one"
      { account := "alice", record := .proof horizon (.lowV "alice" (msg "alice")),
        expect := some .signatureMismatch },
    one "high_s_signature"
      { account := "alice", record := .proof horizon (.highS "alice" (msg "alice")) },
    one "erc1271_long_return"
      { account := "walletA", code := some .magicLong, record := good "walletA" "alice" },
    one "record_trailing_bytes"
      { account := "alice", record := .padded horizon (.signed "alice" (msg "alice")) 32,
        expect := some .malformedRecord },
    { id := "independent_results",
      accounts :=
        [ { account := "alice", record := good "alice" },
          { account := "walletA", code := some .reverts, record := good "walletA" "alice",
            expect := some .erc1271Reverted },
          { account := "bob", record := good "bob" (expiresAt := now), expect := some .expired },
          { account := "walletB", record := .malformed "0x01", code := some .alwaysMagic,
            expect := some .malformedRecord },
          { account := "carol", record := good "carol" } ] } ]

def Case.verdicts (c : Case) : List Verdict :=
  let code : Nat → String → Option (Wallet String) := fun chain a =>
    if chain = c.accountChainId then (c.accounts.find? (·.account == a)).bind (·.code) else none
  verifyAll (Env.ideal "zero" code) ⟨recordsChain, listingName, c.accountChainId, now⟩
    (c.accounts.map fun e => (e.account, e.record.ideal))

def Case.agrees (c : Case) : Bool :=
  c.verdicts == c.accounts.map fun e =>
    match e.expect with
    | none => .accept
    | some r => .reject r

def reasonCode : Reason → String
  | .noRecord => "no_record"
  | .malformedRecord => "malformed_record"
  | .zeroExpiry => "zero_expiry"
  | .emptySignature => "empty_signature"
  | .expired => "expired"
  | .expiryTooFar => "expiry_too_far"
  | .erc1271Reverted => "erc1271_reverted"
  | .erc1271Rejected => "erc1271_rejected"
  | .signatureMismatch => "signature_mismatch"

/-- uint256 values are decimal strings. -/
def num (n : Nat) : Json := Json.str (toString n)

def msgJson (m : Msg) : Json :=
  Json.mkObj [("domainChainId", num m.domainChainId), ("name", .str m.node),
    ("accountChainId", num m.accountChainId), ("account", .str m.account),
    ("expiresAt", num m.expiresAt)]

def sigJson : SigSpec → Json
  | .raw h => Json.mkObj [("kind", "raw"), ("hex", .str h)]
  | .signed s m => Json.mkObj [("kind", "signed"), ("signer", .str s), ("message", msgJson m)]
  | .lowV s m => Json.mkObj [("kind", "signed"), ("signer", .str s), ("message", msgJson m),
      ("vOffset", Json.num (-27 : Int))]
  | .highS s m => Json.mkObj [("kind", "signed"), ("signer", .str s), ("message", msgJson m),
      ("highS", true)]

def recordJson : RecordSpec → Json
  | .absent => Json.mkObj [("kind", "absent")]
  | .malformed h => Json.mkObj [("kind", "malformed"), ("hex", .str h)]
  | .proof e s => Json.mkObj [("kind", "proof"), ("expiresAt", num e), ("signature", sigJson s)]
  | .padded e s k => Json.mkObj [("kind", "proof"), ("expiresAt", num e), ("signature", sigJson s),
      ("trailingZeroBytes", Json.num (k : Nat))]

def codeJson : Option (Wallet String) → Json
  | none => .null
  | some (.owner o) => Json.mkObj [("behaviour", "owner"), ("owner", .str o)]
  | some .alwaysMagic => Json.mkObj [("behaviour", "always_magic")]
  | some .magicLong => Json.mkObj [("behaviour", "magic_long")]
  | some .wrongValue => Json.mkObj [("behaviour", "wrong_value")]
  | some .returnsNothing => Json.mkObj [("behaviour", "returns_nothing")]
  | some .reverts => Json.mkObj [("behaviour", "reverts")]

def entryJson (e : Entry) (v : Verdict) : Json :=
  Json.mkObj [("account", .str e.account), ("code", codeJson e.code),
    ("record", recordJson e.record),
    ("expect", match v with
      | .accept => Json.mkObj [("verified", true), ("reason", .null)]
      | .reject r => Json.mkObj [("verified", false), ("reason", .str (reasonCode r))])]

def caseJson (c : Case) : Json :=
  Json.mkObj [("id", .str c.id), ("recordsChainId", num recordsChain),
    ("name", .str listingName), ("accountChainId", num c.accountChainId), ("now", num now),
    ("accounts", .arr (c.accounts.zipWith entryJson c.verdicts).toArray)]

def actorsJson : Json :=
  Json.mkObj <|
    (keys.map fun (n, i) => (n, Json.mkObj [("kind", "key"), ("keyIndex", Json.num i)])) ++
    (contracts.map fun (n, a) => (n, Json.mkObj [("kind", "contract"), ("address", .str a)])) ++
    [("zero", Json.mkObj [("kind", "contract"), ("address", .str zeroAddress)])]

def ensip28Json : Json :=
  Json.mkObj [("schema", Json.num 1),
    ("domain", Json.mkObj [("name", "ENS Name Owned Accounts"), ("version", "1")]),
    ("type", "Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)"),
    ("mnemonic", .str mnemonic), ("actors", actorsJson),
    ("cases", .arr (cases.map caseJson).toArray)]

/-! ### Round-robin traces -/

open Ether8.Swrr (stepList pickList)

structure Trace where
  id : String
  /-- Index = provider; weight 0 = not in the routing set. -/
  weights : List Nat
  /-- Per order, the providers the buyer's constraints rule out. -/
  excluded : List (List Nat)
  /-- Per order, the providers out of the routing set (health, capacity, slash):
  they neither accrue nor win, and their credit stays frozen. Missing = none. -/
  removed : List (List Nat) := []

def freeOrders (k : Nat) : List (List Nat) := List.replicate k []

def traces : List Trace :=
  [ { id := "weights_5_1_1", weights := [5, 1, 1], excluded := freeOrders 14 },
    { id := "equal_weights_ties", weights := [1, 1, 1, 1], excluded := freeOrders 8 },
    { id := "outside_routing_set", weights := [3, 0, 2], excluded := freeOrders 10 },
    { id := "sixteen_providers",
      weights := [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
      excluded := freeOrders 136 },
    { id := "skips_defer_a_turn", weights := [1, 1, 1],
      excluded := List.replicate 6 [0] ++ freeOrders 6 },
    { id := "mixed_exclusions", weights := [4, 3, 2, 1, 1],
      excluded := [[], [0], [0, 1], [], [0, 1, 2], [3], [], [4, 3], [], [0], [], []] },
    { id := "nobody_allowed", weights := [2, 0, 1], excluded := [[], [0, 2], [], []] },
    { id := "leaves_and_returns", weights := [3, 2, 1], excluded := freeOrders 14,
      removed := freeOrders 2 ++ List.replicate 4 [1] ++ freeOrders 8 },
    { id := "toggles_every_other_order", weights := [1, 1, 1], excluded := freeOrders 12,
      removed := (List.replicate 6 [[], [2]]).flatten },
    { id := "removed_and_excluded", weights := [4, 3, 2, 1],
      excluded := [[], [], [1], [], [1], [], [], []],
      removed := [[], [0], [0], [0], [], [], [], []] } ]

def traceJson (t : Trace) : Json :=
  let n := t.weights.length
  let w : Nat → Nat := fun i => t.weights.getD i 0
  let nats (l : List Nat) : Json := .arr (l.map (fun (i : Nat) => Json.num i)).toArray
  let rec go (j : Nat) (credits : List Int) : List (List Nat) → List Json
    | [] => []
    | x :: rest =>
      let out := t.removed.getD j []
      let active : Nat → Nat := fun i => if out.contains i then 0 else w i
      let o : Ether8.Swrr.Order := fun i => !x.contains i
      let after := stepList n active o credits
      Json.mkObj [("excluded", nats x), ("removed", nats out),
        ("winner", match pickList n active o credits with | some p => Json.num p | none => .null),
        ("credits", .arr (after.map (fun c => Json.str (toString c))).toArray)]
        :: go (j + 1) after rest
  Json.mkObj [("id", .str t.id),
    ("weights", .arr (t.weights.map (fun (x : Nat) => Json.num x)).toArray),
    ("orders", .arr (go 0 (List.replicate n 0) t.excluded).toArray)]

def swrrJson : Json :=
  Json.mkObj [("schema", Json.num 1), ("traces", .arr (traces.map traceJson).toArray)]

end Export

def main : IO UInt32 := do
  let bad := Export.cases.filter (!·.agrees)
  unless bad.isEmpty do
    IO.eprintln s!"cases disagree with the decision procedure: {bad.map (·.id)}"
    return 1
  IO.FS.createDirAll "vectors"
  IO.FS.writeFile "vectors/ensip28.spec.json" (Export.ensip28Json.pretty ++ "\n")
  IO.FS.writeFile "vectors/swrr.traces.json" (Export.swrrJson.pretty ++ "\n")
  IO.println s!"wrote {Export.cases.length} ENSIP-28 cases, {Export.traces.length} traces"
  return 0

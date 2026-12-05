/-!
Order lifecycle and escrow.

`open → delivered → released`, or `delivered → disputed → released | refunded`,
or `open → refunded`. The route fee is held with the order and accrues to the
fee pool only on release. Signature checks are inputs: the action states which
signatures the caller supplied.
-/
namespace Ether8.Escrow

inductive Status where
  | opened
  | delivered
  | disputed
  | released
  | refunded
  deriving DecidableEq, Repr

structure Order where
  price : Nat
  fee : Nat
  deadline : Nat
  status : Status := .opened
  deliveredAt : Nat := 0
  disputedAt : Nat := 0
  bond : Nat := 0
  deriving DecidableEq, Repr

structure State where
  orders : List Order := []
  /-- The contract's balance in the pool manager. -/
  claims : Nat := 0
  /-- Accrued route fees not yet swept; part of `claims`. -/
  fees : Nat := 0
  deriving DecidableEq, Repr

/-- An action on an existing order. -/
inductive Act where
  | deliver (providerSigned : Bool)
  | release (cosigned : Bool)
  | claimAfterWindow
  | dispute (byBuyer : Bool) (bond : Nat)
  | resolveDispute
  | refund
  deriving DecidableEq, Repr

inductive Action where
  | buy (price fee deadline : Nat)
  | on (id : Nat) (act : Act)
  | sweep

/-- The new order, and what moves into escrow, out of it, and into the fee pool.
`none` means the call reverts. -/
structure Effect where
  order : Order
  paidIn : Nat := 0
  paidOut : Nat := 0
  accrued : Nat := 0

def apply (window now : Nat) (o : Order) : Act → Option Effect
  | .deliver sig =>
    if o.status = .opened ∧ sig ∧ now < o.deadline then
      some { order := { o with status := .delivered, deliveredAt := now } }
    else none
  | .release cosigned =>
    if (o.status = .delivered ∨ o.status = .disputed) ∧ cosigned then
      -- a disputed order also hands the buyer's bond to the provider
      some { order := { o with status := .released }, paidOut := o.price + o.bond,
             accrued := o.fee }
    else none
  | .claimAfterWindow =>
    if o.status = .delivered ∧ o.deliveredAt + window < now then
      some { order := { o with status := .released }, paidOut := o.price + o.bond,
             accrued := o.fee }
    else none
  | .dispute byBuyer bond =>
    if o.status = .delivered ∧ byBuyer ∧ now ≤ o.deliveredAt + window then
      some { order := { o with status := .disputed, disputedAt := now, bond }, paidIn := bond }
    else none
  | .resolveDispute =>
    if o.status = .disputed ∧ o.disputedAt + window < now then
      some { order := { o with status := .refunded }, paidOut := o.price + o.fee + o.bond }
    else none
  | .refund =>
    if o.status = .opened ∧ o.deadline < now then
      some { order := { o with status := .refunded }, paidOut := o.price + o.fee + o.bond }
    else none

def step (window now : Nat) (s : State) : Action → Option State
  | .buy price fee deadline =>
    some { s with orders := s.orders ++ [{ price, fee, deadline }],
                  claims := s.claims + (price + fee) }
  | .on id act =>
    match s.orders[id]? with
    | none => none
    | some o =>
      (apply window now o act).map fun e =>
        { orders := s.orders.set id e.order,
          claims := s.claims + e.paidIn - e.paidOut,
          fees := s.fees + e.accrued }
  | .sweep => some { s with claims := s.claims - s.fees, fees := 0 }

/-- States reachable from empty, at any times. Reverted calls change nothing. -/
inductive Reachable (window : Nat) : State → Prop where
  | init : Reachable window {}
  | step {s s' now a} : Reachable window s → step window now s a = some s' → Reachable window s'

/-- What one order keeps in escrow. -/
def held (o : Order) : Nat :=
  match o.status with
  | .opened | .delivered => o.price + o.fee
  | .disputed => o.price + o.fee + o.bond
  | .released | .refunded => 0

def heldSum : List Order → Nat
  | [] => 0
  | o :: os => held o + heldSum os

theorem heldSum_append (l : List Order) (o : Order) : heldSum (l ++ [o]) = heldSum l + held o := by
  induction l with
  | nil => simp [heldSum]
  | cons x l ih => simp only [List.cons_append, heldSum, ih]; omega

theorem heldSum_set {l : List Order} {i : Nat} {o o' : Order} (h : l[i]? = some o) :
    heldSum (l.set i o') + held o = heldSum l + held o' := by
  induction l generalizing i with
  | nil => simp at h
  | cons x l ih =>
    cases i with
    | zero => simp at h; subst h; simp only [List.set_cons_zero, heldSum]; omega
    | succ i =>
      simp at h
      have := ih h
      simp only [List.set_cons_succ, heldSum]; omega

/-- An order that has not been disputed carries no bond. -/
def BondOnlyDisputed (o : Order) : Prop :=
  (o.status = .opened ∨ o.status = .delivered) → o.bond = 0

/-- Each action moves exactly the change in what the order holds. -/
theorem apply_balance {window now o act e} (hb : BondOnlyDisputed o)
    (h : apply window now o act = some e) :
    held e.order + e.paidOut + e.accrued = held o + e.paidIn ∧ BondOnlyDisputed e.order := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc
  · have := hb (Or.inl hc.1)
    simp [held, hc.1, BondOnlyDisputed, this]
  · rcases hc.1 with hs | hs
    · have := hb (Or.inr hs)
      simp [held, hs, BondOnlyDisputed, this]
    · simp [held, hs, BondOnlyDisputed]; omega
  · have := hb (Or.inr hc.1)
    simp [held, hc.1, BondOnlyDisputed, this]
  · simp [held, hc.1, BondOnlyDisputed]
  · simp [held, hc.1, BondOnlyDisputed]
  · have := hb (Or.inl hc.1)
    simp [held, hc.1, BondOnlyDisputed, this]

/-- Escrow conservation: claims are exactly price plus fee of every unsettled
order, plus the bonds of disputed ones, plus unswept fees. -/
theorem conservation {window s} (h : Reachable window s) :
    s.claims = heldSum s.orders + s.fees ∧ ∀ o ∈ s.orders, BondOnlyDisputed o := by
  induction h with
  | init => simp [heldSum]
  | @step s s' now a _ hstep ih =>
    obtain ⟨hsum, hb⟩ := ih
    cases a with
    | buy price fee deadline =>
      cases hstep
      refine ⟨?_, fun o ho => ?_⟩
      · simp only [heldSum_append, held, hsum]; omega
      · rcases List.mem_append.1 ho with ho | ho
        · exact hb o ho
        · simp at ho; subst ho; intro _; rfl
    | sweep =>
      cases hstep
      exact ⟨by show s.claims - s.fees = heldSum s.orders + 0; omega, hb⟩
    | on id act =>
      simp only [step] at hstep
      split at hstep
      · cases hstep
      · rename_i o ho
        obtain ⟨e, he, rfl⟩ := Option.map_eq_some_iff.1 hstep
        have ⟨hbal, hb'⟩ := apply_balance (hb o (List.mem_of_getElem? ho)) he
        have hset := heldSum_set (o' := e.order) ho
        refine ⟨?_, fun x hx => ?_⟩
        · simp only; omega
        · rcases List.mem_or_eq_of_mem_set hx with hx | rfl
          · exact hb x hx
          · exact hb'

/-- No release without a co-signed receipt, or a delivery whose window elapsed. -/
theorem release_requires {window now o act e} (h : apply window now o act = some e)
    (hr : e.order.status = .released) :
    (act = .release true ∧ (o.status = .delivered ∨ o.status = .disputed)) ∨
    (act = .claimAfterWindow ∧ o.status = .delivered ∧ o.deliveredAt + window < now) := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    first
      | exact Or.inl ⟨by rw [hc.2], hc.1⟩
      | exact Or.inr ⟨rfl, hc⟩
      | cases hr

/-- A refund is either an order never delivered whose deadline passed, or a
dispute that has stood for a whole window. A delivered order is never refunded directly. -/
theorem refund_requires {window now o act e} (h : apply window now o act = some e)
    (hr : e.order.status = .refunded) :
    (act = .refund ∧ o.status = .opened ∧ o.deadline < now) ∨
    (act = .resolveDispute ∧ o.status = .disputed ∧ o.disputedAt + window < now) := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    first
      | exact Or.inl ⟨rfl, hc⟩
      | exact Or.inr ⟨rfl, hc⟩
      | cases hr

/-- Settled orders never move again, so nothing is paid twice. -/
theorem settled_final {window now o act} (h : o.status = .released ∨ o.status = .refunded) :
    apply window now o act = none := by
  rcases h with h | h <;> cases act <;> simp [apply, h]

/-- However late the dispute, the provider has a whole window after it in which
the refund cannot be taken and a co-signed receipt still releases the order. -/
theorem dispute_leaves_window {window t t' o bond e}
    (h : apply window t o (.dispute true bond) = some e) (ht : t' ≤ t + window) :
    apply window t' e.order .resolveDispute = none ∧
    (apply window t' e.order (.release true)).map (·.order.status) = some .released := by
  simp only [apply] at h
  split at h <;> cases h
  simp [apply, show ¬ t + window < t' by omega]

end Ether8.Escrow

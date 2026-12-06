/-!
Order lifecycle and escrow (DC8, DC11, DC27).

`open → delivered → released`, or `delivered → disputed → released | burned`,
or `open → refunded`. The route fee is held with the order and accrues to the
fee pool on release and on burn. A dispute that stands burns the price: neither
the buyer nor the provider gets it back, so every order that is not refunded for
non-delivery costs its buyer `price + fee`. Signature checks are inputs: the
action states which signatures the caller supplied.

Each order keeps the terms it was opened with: `due` is the opening time plus
the rule set's delivery window, and `window` is its challenge window.
-/
namespace Ether8.Escrow

inductive Status where
  | opened
  | delivered
  | disputed
  | released
  | refunded
  | burned
  deriving DecidableEq, Repr

structure Order where
  price : Nat
  fee : Nat
  /-- Delivery must happen before this time. -/
  due : Nat
  /-- The challenge window. -/
  window : Nat
  status : Status := .opened
  deliveredAt : Nat := 0
  disputedAt : Nat := 0
  deriving DecidableEq, Repr

structure State where
  orders : List Order := []
  /-- The contract's escrow balance in the pool manager. -/
  claims : Nat := 0
  /-- Accrued route fees not yet swept; part of `claims`. -/
  fees : Nat := 0
  /-- Burned prices not yet sent to the burn sink; part of `claims`. -/
  burnt : Nat := 0
  deriving DecidableEq, Repr

/-- An action on an existing order. -/
inductive Act where
  | deliver (providerSigned : Bool)
  | release (cosigned : Bool)
  | claimAfterWindow
  | dispute (byBuyer : Bool)
  | resolveDispute
  | refund
  deriving DecidableEq, Repr

inductive Action where
  | buy (price fee due window : Nat)
  | on (id : Nat) (act : Act)
  | sweep

/-- The new order, and what leaves escrow: paid out (to the provider or the
buyer), accrued to the fee pool, or burned. `none` means the call reverts. -/
structure Effect where
  order : Order
  paidOut : Nat := 0
  accrued : Nat := 0
  burnt : Nat := 0

def apply (now : Nat) (o : Order) : Act → Option Effect
  | .deliver sig =>
    if o.status = .opened ∧ sig ∧ now < o.due then
      some { order := { o with status := .delivered, deliveredAt := now } }
    else none
  | .release cosigned =>
    if (o.status = .delivered ∨ o.status = .disputed) ∧ cosigned then
      some { order := { o with status := .released }, paidOut := o.price, accrued := o.fee }
    else none
  | .claimAfterWindow =>
    if o.status = .delivered ∧ o.deliveredAt + o.window < now then
      some { order := { o with status := .released }, paidOut := o.price, accrued := o.fee }
    else none
  | .dispute byBuyer =>
    if o.status = .delivered ∧ byBuyer ∧ now ≤ o.deliveredAt + o.window then
      some { order := { o with status := .disputed, disputedAt := now } }
    else none
  | .resolveDispute =>
    if o.status = .disputed ∧ o.disputedAt + o.window < now then
      some { order := { o with status := .burned }, accrued := o.fee, burnt := o.price }
    else none
  | .refund =>
    if o.status = .opened ∧ o.due < now then
      some { order := { o with status := .refunded }, paidOut := o.price + o.fee }
    else none

def step (now : Nat) (s : State) : Action → Option State
  | .buy price fee due window =>
    some { s with orders := s.orders ++ [{ price, fee, due, window }],
                  claims := s.claims + (price + fee) }
  | .on id act =>
    match s.orders[id]? with
    | none => none
    | some o =>
      (apply now o act).map fun e =>
        { orders := s.orders.set id e.order,
          claims := s.claims - e.paidOut,
          fees := s.fees + e.accrued,
          burnt := s.burnt + e.burnt }
  | .sweep => some { s with claims := s.claims - (s.fees + s.burnt), fees := 0, burnt := 0 }

/-- States reachable from empty, at any times. Reverted calls change nothing. -/
inductive Reachable : State → Prop where
  | init : Reachable {}
  | step {s s' now a} : Reachable s → step now s a = some s' → Reachable s'

/-- What one order keeps in escrow. -/
def held (o : Order) : Nat :=
  match o.status with
  | .opened | .delivered | .disputed => o.price + o.fee
  | .released | .refunded | .burned => 0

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

/-- Each action moves exactly the change in what the order holds. -/
theorem apply_balance {now o act e} (h : apply now o act = some e) :
    held e.order + e.paidOut + e.accrued + e.burnt = held o := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc
  · simp [held, hc.1]
  · rcases hc.1 with hs | hs <;> simp [held, hs]
  · simp [held, hc.1]
  · simp [held, hc.1]
  · simp [held, hc.1]; omega
  · simp [held, hc.1]

/-- Escrow conservation: claims are exactly price plus fee of every unsettled
order, plus unswept fees and burned prices. -/
theorem conservation {s} (h : Reachable s) : s.claims = heldSum s.orders + s.fees + s.burnt := by
  induction h with
  | init => simp [heldSum]
  | @step s s' now a _ hstep ih =>
    cases a with
    | buy price fee due window =>
      cases hstep
      simp only [heldSum_append, held, ih]; omega
    | sweep =>
      cases hstep
      show s.claims - (s.fees + s.burnt) = heldSum s.orders + 0 + 0
      omega
    | on id act =>
      simp only [step] at hstep
      split at hstep
      · cases hstep
      · rename_i o ho
        obtain ⟨e, he, rfl⟩ := Option.map_eq_some_iff.1 hstep
        have hbal := apply_balance he
        have hset := heldSum_set (o' := e.order) ho
        show s.claims - e.paidOut =
          heldSum (s.orders.set id e.order) + (s.fees + e.accrued) + (s.burnt + e.burnt)
        omega

/-- No release without a co-signed receipt, or a delivery whose window elapsed. -/
theorem release_requires {now o act e} (h : apply now o act = some e)
    (hr : e.order.status = .released) :
    (act = .release true ∧ (o.status = .delivered ∨ o.status = .disputed)) ∨
    (act = .claimAfterWindow ∧ o.status = .delivered ∧ o.deliveredAt + o.window < now) := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    first
      | exact Or.inl ⟨by rw [hc.2], hc.1⟩
      | exact Or.inr ⟨rfl, hc⟩
      | cases hr

/-- A refund is only for an order never delivered whose delivery time passed.
A delivered or disputed order is never refunded. -/
theorem refund_requires {now o act e} (h : apply now o act = some e)
    (hr : e.order.status = .refunded) :
    act = .refund ∧ o.status = .opened ∧ o.due < now := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    first
      | exact ⟨rfl, hc⟩
      | cases hr

/-- A burn is only a dispute that has stood for a whole window. -/
theorem burn_requires {now o act e} (h : apply now o act = some e)
    (hr : e.order.status = .burned) :
    act = .resolveDispute ∧ o.status = .disputed ∧ o.disputedAt + o.window < now := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    first
      | exact ⟨rfl, hc⟩
      | cases hr

/-- A disputed order pays nothing back to its buyer: it is either released to
the provider or burned. So a dispute never makes an order free (DC27-a). -/
theorem disputed_not_refunded {now o act e} (hd : o.status = .disputed)
    (h : apply now o act = some e) :
    (e.order.status = .released ∧ e.paidOut = o.price) ∨
    (e.order.status = .burned ∧ e.paidOut = 0 ∧ e.burnt = o.price) := by
  cases act <;> simp only [apply] at h <;> split at h <;> cases h <;> rename_i hc <;>
    simp_all

/-- Settled orders never move again, so nothing is paid twice. -/
theorem settled_final {now o act}
    (h : o.status = .released ∨ o.status = .refunded ∨ o.status = .burned) :
    apply now o act = none := by
  rcases h with h | h | h <;> cases act <;> simp [apply, h]

/-- However late the dispute, the provider has a whole window after it in which
the burn cannot be taken and a co-signed receipt still releases the order. -/
theorem dispute_leaves_window {t t' o e}
    (h : apply t o (.dispute true) = some e) (ht : t' ≤ t + o.window) :
    apply t' e.order .resolveDispute = none ∧
    (apply t' e.order (.release true)).map (·.order.status) = some .released := by
  simp only [apply] at h
  split at h <;> cases h
  simp [apply, show ¬ t + o.window < t' by omega]

end Ether8.Escrow

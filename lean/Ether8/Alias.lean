/-!
Alias-graph hygiene over record linking.

A record is created by the first write to a canonical name. A link makes another
name serve that record; links point at records, never at names. A name with
neither serves the default record, which no operation can write.
-/
namespace Ether8.Alias

variable {Name Value : Type} [DecidableEq Name]

structure State (Name Value : Type) where
  /-- The committed index of canonical names. -/
  index : Name → Bool
  /-- The record a name serves. -/
  recordOf : Name → Option Nat
  data : Nat → Value
  next : Nat

def set {α β : Type} [DecidableEq α] (f : α → β) (a : α) (b : β) : α → β :=
  fun x => if x = a then b else f x

def resolve (default : Value) (s : State Name Value) (name : Name) : Value :=
  match s.recordOf name with
  | some r => s.data r
  | none => default

inductive Op (Name Value : Type) where
  /-- Add a name to the committed index; it must not be an alias. -/
  | commit (name : Name)
  /-- Reserve or rotate: write a canonical name's record in place. -/
  | write (canonical : Name) (value : Value)
  | link (alias target : Name)
  | unlink (alias : Name)

def step (s : State Name Value) : Op Name Value → Option (State Name Value)
  | .commit c =>
    if s.recordOf c = none then some { s with index := set s.index c true } else none
  | .write c v =>
    if s.index c then
      match s.recordOf c with
      | some r => some { s with data := set s.data r v }
      | none => some { s with recordOf := set s.recordOf c (some s.next),
                              data := set s.data s.next v, next := s.next + 1 }
    else none
  | .link a t =>
    if s.index t ∧ ¬ s.index a then
      match s.recordOf t with
      | some r => some { s with recordOf := set s.recordOf a (some r) }
      | none => none
    else none
  | .unlink a =>
    if s.index a then none else some { s with recordOf := set s.recordOf a none }

def empty (v : Value) : State Name Value :=
  ⟨fun _ => false, fun _ => none, fun _ => v, 0⟩

inductive Reachable (v : Value) : State Name Value → Prop where
  | init : Reachable v (empty v)
  | step {s s' op} : Reachable v s → step s op = some s' → Reachable v s'

structure Inv (s : State Name Value) : Prop where
  /-- Every served record is the own record of some indexed canonical name. -/
  owned : ∀ name r, s.recordOf name = some r → ∃ c, s.index c = true ∧ s.recordOf c = some r
  /-- Two canonical names never share a record. -/
  distinct : ∀ c d r, s.index c = true → s.index d = true →
    s.recordOf c = some r → s.recordOf d = some r → c = d
  fresh : ∀ name r, s.recordOf name = some r → r < s.next

theorem inv_step {s s' : State Name Value} {op} (h : Inv s) (hs : step s op = some s') :
    Inv s' := by
  cases op with
  | commit c =>
    simp only [step] at hs
    split at hs <;> cases hs
    rename_i hc
    refine ⟨fun name r hr => ?_, fun a b r ha hb hra hrb => ?_, h.fresh⟩
    · obtain ⟨d, hd, hdr⟩ := h.owned name r hr
      exact ⟨d, by simp [set, hd], hdr⟩
    · have na : a ≠ c := by intro e; subst e; simp [hc] at hra
      have nb : b ≠ c := by intro e; subst e; simp [hc] at hrb
      simp only [set, na, nb, ite_false] at ha hb
      exact h.distinct a b r ha hb hra hrb
  | write c v =>
    simp only [step] at hs
    split at hs
    · rename_i hc
      split at hs <;> cases hs
      · exact ⟨h.owned, h.distinct, h.fresh⟩
      · rename_i hn
        refine ⟨fun name r hr => ?_, fun a b r ha hb hra hrb => ?_, fun name r hr => ?_⟩
        · by_cases hname : name = c
          · subst hname
            exact ⟨name, hc, hr⟩
          · simp only [set, hname, ite_false] at hr
            obtain ⟨d, hd, hdr⟩ := h.owned name r hr
            have : d ≠ c := by intro e; subst e; rw [hn] at hdr; cases hdr
            exact ⟨d, hd, by simp [set, this, hdr]⟩
        · simp only [set] at hra hrb
          by_cases na : a = c <;> by_cases nb : b = c
          · rw [na, nb]
          · simp only [na, ite_true, nb, ite_false] at hra hrb
            cases hra
            exact absurd (h.fresh b _ hrb) (Nat.lt_irrefl _)
          · simp only [na, ite_false, nb, ite_true] at hra hrb
            cases hrb
            exact absurd (h.fresh a _ hra) (Nat.lt_irrefl _)
          · simp only [na, nb, ite_false] at hra hrb
            exact h.distinct a b r ha hb hra hrb
        · simp only [set] at hr
          by_cases hname : name = c
          · simp only [hname, ite_true] at hr
            cases hr
            exact Nat.lt_succ_self _
          · simp only [hname, ite_false] at hr
            exact Nat.lt_succ_of_lt (h.fresh name r hr)
    · cases hs
  | link a t =>
    simp only [step] at hs
    split at hs
    · rename_i hc
      split at hs <;> cases hs
      rename_i r ht
      have keep : ∀ d, s.index d = true → set s.recordOf a (some r) d = s.recordOf d := by
        intro d hd
        have : d ≠ a := by intro e; subst e; exact hc.2 hd
        simp [set, this]
      refine ⟨fun name q hq => ?_, fun x y q hx hy hqx hqy => ?_, fun name q hq => ?_⟩
      · simp only [set] at hq
        by_cases hname : name = a
        · simp only [hname, ite_true] at hq
          cases hq
          exact ⟨t, hc.1, by simp only [keep t hc.1, ht]⟩
        · simp only [hname, ite_false] at hq
          obtain ⟨d, hd, hdr⟩ := h.owned name q hq
          exact ⟨d, hd, by simp only [keep d hd, hdr]⟩
      · simp only [keep x hx] at hqx
        simp only [keep y hy] at hqy
        exact h.distinct x y q hx hy hqx hqy
      · simp only [set] at hq
        by_cases hname : name = a
        · simp only [hname, ite_true] at hq
          cases hq
          exact h.fresh t _ ht
        · simp only [hname, ite_false] at hq
          exact h.fresh name q hq
    · cases hs
  | unlink a =>
    simp only [step] at hs
    split at hs <;> cases hs
    rename_i hc
    have keep : ∀ d, s.index d = true → set s.recordOf a none d = s.recordOf d := by
      intro d hd
      have : d ≠ a := by intro e; subst e; exact hc hd
      simp [set, this]
    have sub : ∀ name q, set s.recordOf a none name = some q → s.recordOf name = some q := by
      intro name q hq
      simp only [set] at hq
      split at hq
      · cases hq
      · exact hq
    refine ⟨fun name q hq => ?_, fun x y q hx hy hqx hqy => ?_, fun name q hq => ?_⟩
    · obtain ⟨d, hd, hdr⟩ := h.owned name q (sub name q hq)
      exact ⟨d, hd, by simp only [keep d hd, hdr]⟩
    · exact h.distinct x y q hx hy (sub x q hqx) (sub y q hqy)
    · exact h.fresh name q (sub name q hq)

theorem inv {v : Value} {s : State Name Value} (h : Reachable v s) : Inv s := by
  induction h with
  | init => exact ⟨by simp [empty], by simp [empty], by simp [empty]⟩
  | step _ hs ih => exact inv_step ih hs

/-- An alias is linked only to a record whose canonical name is in the index. -/
theorem links_only_indexed {v : Value} {s : State Name Value} (h : Reachable v s) {name r}
    (hr : s.recordOf name = some r) : ∃ c, s.index c = true ∧ s.recordOf c = some r :=
  (inv h).owned name r hr

/-- Rotation is in place: a canonical name's record number never changes. -/
theorem canonical_record_stable {s s' : State Name Value} {op c r}
    (hc : s.index c = true) (hr : s.recordOf c = some r) (hs : step s op = some s') :
    s'.recordOf c = some r := by
  cases op with
  | commit d =>
    simp only [step] at hs
    split at hs <;> cases hs
    exact hr
  | write d v =>
    simp only [step] at hs
    split at hs
    · split at hs <;> cases hs
      · exact hr
      · rename_i hn
        have : c ≠ d := by intro e; subst e; rw [hn] at hr; cases hr
        simp [set, this, hr]
    · cases hs
  | link a t =>
    simp only [step] at hs
    split at hs
    · rename_i hl
      split at hs <;> cases hs
      have : c ≠ a := by intro e; subst e; exact hl.2 hc
      simp [set, this, hr]
    · cases hs
  | unlink a =>
    simp only [step] at hs
    split at hs <;> cases hs
    rename_i hl
    have : c ≠ a := by intro e; subst e; exact hl hc
    simp [set, this, hr]

/-- Every name on a canonical name's record serves what was just written to it. -/
theorem aliases_follow (default : Value) {s s' : State Name Value} {c name r v}
    (hc : s.recordOf c = some r) (hn : s.recordOf name = some r)
    (hs : step s (.write c v) = some s') : resolve default s' name = v := by
  simp only [step] at hs
  split at hs
  · simp only [hc] at hs
    cases hs
    simp [resolve, hn, set]
  · cases hs

/-- A write changes only the names that serve that record. -/
theorem write_is_local (default : Value) {s s' : State Name Value} {c name r v}
    (hc : s.recordOf c = some r) (hn : s.recordOf name ≠ some r)
    (hs : step s (.write c v) = some s') : resolve default s' name = resolve default s name := by
  simp only [step] at hs
  split at hs
  · simp only [hc] at hs
    cases hs
    simp only [resolve]
    cases hq : s.recordOf name with
    | none => rfl
    | some q =>
      have : q ≠ r := by intro e; subst e; exact hn hq
      simp [set, this]
  · cases hs

omit [DecidableEq Name] in
/-- A name never linked or written serves the default record. -/
theorem unknown_is_default (default : Value) (s : State Name Value) (name : Name)
    (h : s.recordOf name = none) : resolve default s name = default := by
  simp [resolve, h]

end Ether8.Alias

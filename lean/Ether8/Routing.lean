import Ether8.Sum
/-!
Routing invariants for an award at the end of an auction or of an epoch.

Sponsored: a bid is filled only if it passed the eligibility gate. Organic:
weights are a function of scores alone and no auction state is an input.
-/
namespace Ether8.Routing

variable {P : Type} [DecidableEq P]

/-! ### Sponsored -/

structure Bid (P : Type) where
  owner : P
  units : Nat

/-- Add units to an owner's allocation, keeping one entry per owner. -/
def credit (p : P) (u : Nat) : List (P × Nat) → List (P × Nat)
  | [] => [(p, u)]
  | (q, v) :: t => if p = q then (q, v + u) :: t else (q, v) :: credit p u t

/-- Filled bids, gated by `eligible`, aggregated per owner and listed in order of
each owner's first filled bid. -/
def fill (eligible : P → Bool) (acc : List (P × Nat)) : List (Bid P) → List (P × Nat)
  | [] => acc
  | b :: bs =>
    fill eligible (if eligible b.owner ∧ 0 < b.units then credit b.owner b.units acc else acc) bs

def allocate (eligible : P → Bool) (bids : List (Bid P)) : List (P × Nat) :=
  fill eligible [] bids

def total : List (P × Nat) → Nat
  | [] => 0
  | (_, u) :: t => u + total t

def sold (eligible : P → Bool) : List (Bid P) → Nat
  | [] => 0
  | b :: bs => (if eligible b.owner then b.units else 0) + sold eligible bs

/-- The largest holder; on a tie, the one whose first filled bid came earlier. -/
def top : List (P × Nat) → Option (P × Nat)
  | [] => none
  | x :: t =>
    match top t with
    | none => some x
    | some y => if y.2 ≤ x.2 then some x else some y

structure Award (P : Type) where
  weights : List (P × Nat)
  title : Option P
  expiry : Nat

def award (eligible : P → Bool) (fills : List (Bid P)) (epochEnd : Nat) : Award P :=
  let w := allocate eligible fills
  ⟨w, (top w).map (·.1), epochEnd⟩

theorem total_credit (p : P) (u) (l : List (P × Nat)) : total (credit p u l) = total l + u := by
  induction l with
  | nil => simp [credit, total]
  | cons x t ih =>
    obtain ⟨q, v⟩ := x
    simp only [credit]
    split <;> simp only [total, ih] <;> omega

theorem mem_credit {p : P} {u l x} (h : x ∈ credit p u l) :
    x.1 = p ∨ x ∈ l := by
  induction l with
  | nil => simp [credit] at h; simp [h]
  | cons y t ih =>
    obtain ⟨q, v⟩ := y
    simp only [credit] at h
    split at h
    · rename_i hpq
      rcases List.mem_cons.1 h with rfl | h
      · exact Or.inl hpq.symm
      · exact Or.inr (List.mem_cons_of_mem _ h)
    · rcases List.mem_cons.1 h with rfl | h
      · exact Or.inr List.mem_cons_self
      · exact (ih h).imp_right (List.mem_cons_of_mem _)

theorem credit_pos {p : P} {u l} (hu : 0 < u) (hl : ∀ x ∈ l, 0 < x.2) :
    ∀ x ∈ credit p u l, 0 < x.2 := by
  induction l with
  | nil => simpa [credit] using hu
  | cons y t ih =>
    obtain ⟨q, v⟩ := y
    have hv : 0 < v := hl (q, v) List.mem_cons_self
    have ht : ∀ x ∈ t, 0 < x.2 := fun x hx => hl x (List.mem_cons_of_mem _ hx)
    intro x hx
    simp only [credit] at hx
    split at hx
    · rcases List.mem_cons.1 hx with rfl | hx
      · show 0 < v + u; omega
      · exact ht x hx
    · rcases List.mem_cons.1 hx with rfl | hx
      · exact hv
      · exact ih ht x hx

theorem fill_eligible (eligible : P → Bool) (bids : List (Bid P)) (acc)
    (h : ∀ x ∈ acc, eligible x.1 = true ∧ 0 < x.2) :
    ∀ x ∈ fill eligible acc bids, eligible x.1 = true ∧ 0 < x.2 := by
  induction bids generalizing acc with
  | nil => exact h
  | cons b bs ih =>
    apply ih
    split
    · rename_i hb
      intro x hx
      refine ⟨?_, credit_pos hb.2 (fun y hy => (h y hy).2) x hx⟩
      rcases mem_credit hx with e | e
      · rw [e]; exact hb.1
      · exact (h x e).1
    · exact h

/-- Only eligible providers get weight. -/
theorem weights_eligible (eligible : P → Bool) (bids : List (Bid P)) :
    ∀ x ∈ allocate eligible bids, eligible x.1 = true ∧ 0 < x.2 :=
  fill_eligible eligible bids [] (by simp)

theorem total_fill (eligible : P → Bool) (bids : List (Bid P)) (acc) :
    total (fill eligible acc bids) = total acc + sold eligible bids := by
  induction bids generalizing acc with
  | nil => simp [fill, sold]
  | cons b bs ih =>
    simp only [fill, sold, ih]
    by_cases he : eligible b.owner
    · by_cases hu : 0 < b.units
      · simp [he, hu, total_credit]; omega
      · simp [he, hu]; omega
    · simp [he]

/-- Weights sum to the units sold. -/
theorem weights_sum (eligible : P → Bool) (bids : List (Bid P)) :
    total (allocate eligible bids) = sold eligible bids := by
  rw [allocate, total_fill]; simp [total]

omit [DecidableEq P] in
theorem top_spec {l : List (P × Nat)} {x} (h : top l = some x) : x ∈ l ∧ ∀ y ∈ l, y.2 ≤ x.2 := by
  induction l generalizing x with
  | nil => simp [top] at h
  | cons a t ih =>
    simp only [top] at h
    split at h
    · rename_i hn
      cases h
      have : t = [] := by
        cases t with
        | nil => rfl
        | cons b s => simp only [top] at hn; split at hn <;> (try split at hn) <;> cases hn
      simp [this]
    · rename_i y hy
      have ⟨hm, hmax⟩ := ih hy
      split at h <;> cases h
      · rename_i hle
        refine ⟨List.mem_cons_self, fun z hz => ?_⟩
        rcases List.mem_cons.1 hz with rfl | hz
        · exact Nat.le_refl _
        · exact Nat.le_trans (hmax z hz) hle
      · refine ⟨List.mem_cons_of_mem _ hm, fun z hz => ?_⟩
        rcases List.mem_cons.1 hz with rfl | hz
        · omega
        · exact hmax z hz

/-- The title goes to a top holder, who is eligible. -/
theorem title_top (eligible : P → Bool) (fills end_) (p : P)
    (h : (award eligible fills end_).title = some p) :
    eligible p = true ∧ ∃ u, (p, u) ∈ (award eligible fills end_).weights ∧
      ∀ y ∈ (award eligible fills end_).weights, y.2 ≤ u := by
  simp only [award, Option.map_eq_some_iff] at h
  obtain ⟨⟨q, u⟩, ht, rfl⟩ := h
  have ⟨hm, hmax⟩ := top_spec ht
  exact ⟨(weights_eligible eligible fills _ hm).1, u, hm, hmax⟩

/-- The title expires at the epoch end. -/
theorem expiry_epoch_end (eligible : P → Bool) (fills end_) :
    (award eligible fills end_).expiry = end_ := rfl

/-! ### Organic: basis points from scores -/

def bps : Nat := 10000

/-- `score ^ alpha`, or zero below the floor. -/
def power (floor alpha score : Nat) : Nat := if floor ≤ score then score ^ alpha else 0

def natSum : Nat → (Nat → Nat) → Nat
  | 0, _ => 0
  | n + 1, f => natSum n f + f n

/-- First index holding the largest value below `n`. -/
def argmax (f : Nat → Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => if f (argmax f n) < f n then n else argmax f n

def share (n : Nat) (p : Nat → Nat) (i : Nat) : Nat := bps * p i / natSum n p

/-- Rounded-down shares; the remainder goes to the highest power. All zero when
nobody has any power. -/
def organic (n : Nat) (p : Nat → Nat) (i : Nat) : Nat :=
  if natSum n p = 0 then 0
  else share n p i + if i = argmax p n then bps - natSum n (share n p) else 0

theorem natSum_div_le (n : Nat) (f : Nat → Nat) (d : Nat) :
    natSum n (fun i => f i / d) * d ≤ natSum n f := by
  induction n with
  | zero => simp [natSum]
  | succ n ih =>
    simp only [natSum, Nat.add_mul]
    exact Nat.add_le_add ih (Nat.div_mul_le_self _ _)

theorem natSum_mul (n : Nat) (k : Nat) (f : Nat → Nat) :
    natSum n (fun i => k * f i) = k * natSum n f := by
  induction n with
  | zero => simp [natSum]
  | succ n ih => simp only [natSum, ih, Nat.mul_add]

theorem natSum_add_single (n a x : Nat) (f : Nat → Nat) (h : a < n) :
    natSum n (fun i => f i + if i = a then x else 0) = natSum n f + x := by
  have none : ∀ m, m ≤ a → natSum m (fun i => f i + if i = a then x else 0) = natSum m f := by
    intro m
    induction m with
    | zero => simp [natSum]
    | succ m ih =>
      intro hm
      simp [natSum, ih (by omega), show m ≠ a by omega]
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [natSum]
    by_cases hn : n = a
    · subst hn
      rw [none n (Nat.le_refl _), ite_eq_left rfl]; omega
    · rw [ih (by omega), ite_eq_right hn]; omega

theorem argmax_lt (f : Nat → Nat) (n) (h : 0 < n) : argmax f n < n := by
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [argmax]
    split
    · omega
    · cases n with
      | zero => simp [argmax]
      | succ m => have := ih (by omega); omega

theorem le_argmax (f : Nat → Nat) (n i) (h : i < n) : f i ≤ f (argmax f n) := by
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [argmax]
    by_cases hi : i = n
    · subst hi; split <;> omega
    · have := ih (by omega); split <;> omega

theorem natSum_pos_index {n f} (h : 0 < natSum n f) : ∃ i, i < n ∧ 0 < f i := by
  induction n with
  | zero => simp [natSum] at h
  | succ n ih =>
    by_cases hf : 0 < f n
    · exact ⟨n, by omega, hf⟩
    · simp only [natSum] at h
      obtain ⟨i, hi, hp⟩ := ih (by omega)
      exact ⟨i, by omega, hp⟩

/-- Organic weights sum to 10,000 basis points whenever anyone qualifies. -/
theorem organic_sum (n : Nat) (p : Nat → Nat) (h : 0 < natSum n p) :
    natSum n (organic n p) = bps := by
  have hn : 0 < n := by
    cases n with
    | zero => simp [natSum] at h
    | succ n => omega
  have hle : natSum n (share n p) ≤ bps := by
    have h1 := natSum_div_le n (fun i => bps * p i) (natSum n p)
    rw [natSum_mul] at h1
    exact Nat.le_of_mul_le_mul_right h1 h
  have := natSum_add_single n (argmax p n) (bps - natSum n (share n p)) (share n p) (argmax_lt p n hn)
  have e : organic n p = fun i =>
      share n p i + if i = argmax p n then bps - natSum n (share n p) else 0 := by
    funext i
    simp only [organic, show natSum n p ≠ 0 by omega, ite_false]
  rw [e, this]; omega

/-- Only providers above the floor get organic weight. -/
theorem organic_eligible (n floor alpha : Nat) (score : Nat → Nat) (i : Nat)
    (hw : 0 < organic n (fun j => power floor alpha (score j)) i) : floor ≤ score i := by
  generalize hp : (fun j => power floor alpha (score j)) = p at hw
  have hpi : 0 < p i := by
    unfold organic at hw
    split at hw
    · omega
    rename_i hne
    have h : 0 < natSum n p := Nat.pos_of_ne_zero hne
    by_cases hi : i = argmax p n
    · obtain ⟨j, hj, hpj⟩ := natSum_pos_index h
      have := le_argmax p n j hj
      rw [← hi] at this; omega
    · rw [ite_eq_right hi] at hw
      simp only [share, Nat.add_zero] at hw
      apply Nat.pos_of_ne_zero
      intro h0
      simp [h0] at hw
  subst hp
  simp only [power] at hpi
  split at hpi
  · assumption
  · omega

end Ether8.Routing

-- two equal holders: the earlier first bid takes the title
#guard (Ether8.Routing.award (fun _ : Nat => true) [⟨7, 5⟩, ⟨3, 5⟩] 0).title = some 7

-- nobody qualifies: nobody gets weight
#guard (List.range 3).map (Ether8.Routing.organic 3 (fun _ => 0)) = [0, 0, 0]

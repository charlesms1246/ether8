import Ether8.Sum
/-!
Smooth weighted round-robin over a pool's routing set.

The routing set is the providers `i < n` with `0 < w i`. On every order each of
them gains `w i`; the one with the largest credit among those the order allows
wins (the lowest index on a tie) and loses the pool's total weight. A buyer-side
constraint only restricts who may win, never who accrues. An order that allows
nobody is not served and changes nothing.

Every order pays the same price. The theorems assume a fixed routing set and
fixed weights.
-/
namespace Ether8.Swrr

/-- Which providers an order allows. -/
abbrev Order := Nat → Bool

abbrev Credits := Nat → Int

/-- An order with no constraints. -/
def free : Order := fun _ => true

variable (n : Nat) (w : Nat → Nat)

def total : Int := sumTo n (fun i => (w i : Int))

def live (o : Order) (i : Nat) : Bool := decide (i < n) && o i && decide (0 < w i)

def key (c : Credits) (i : Nat) : Int := c i + w i

def best (o : Order) (c : Credits) : Nat → Option Nat
  | 0 => none
  | k + 1 =>
    match best o c k with
    | none => if live n w o k then some k else none
    | some j => if live n w o k ∧ key w c j < key w c k then some k else some j

def pick (o : Order) (c : Credits) : Option Nat := best n w o c n

def step (o : Order) (c : Credits) : Credits :=
  match pick n w o c with
  | none => c
  | some p => fun i => if i < n then key w c i - (if i = p then total n w else 0) else c i

/-! ### Selection -/

theorem best_none {o c k} (h : best n w o c k = none) : ∀ i, i < k → live n w o i = false := by
  induction k with
  | zero => intro i hi; omega
  | succ k ih =>
    simp only [best] at h
    intro i hi
    split at h
    · rename_i hk
      split at h
      · cases h
      · rename_i hl
        by_cases hik : i = k
        · subst hik; simpa using hl
        · exact ih hk i (by omega)
    · split at h <;> cases h

theorem best_some {o c k j} (h : best n w o c k = some j) :
    live n w o j = true ∧ j < k ∧ ∀ i, i < k → live n w o i = true → key w c i ≤ key w c j := by
  induction k generalizing j with
  | zero => simp [best] at h
  | succ k ih =>
    simp only [best] at h
    split at h
    · rename_i hn
      split at h <;> cases h
      refine ⟨by assumption, by omega, fun i hi hl => ?_⟩
      by_cases hik : i = k
      · subst hik; omega
      · rw [best_none n w hn i (by omega)] at hl; cases hl
    · rename_i j' hj'
      have ⟨hl', hlt, hmax⟩ := ih hj'
      split at h <;> cases h
      · rename_i hc
        refine ⟨hc.1, by omega, fun i hi hl => ?_⟩
        by_cases hik : i = k
        · subst hik; omega
        · have := hmax i (by omega) hl; omega
      · rename_i hc
        refine ⟨hl', by omega, fun i hi hl => ?_⟩
        by_cases hik : i = k
        · subst hik
          have : ¬ key w c j < key w c i := fun h' => hc ⟨hl, h'⟩
          omega
        · exact hmax i (by omega) hl

theorem pick_spec {o c p} (h : pick n w o c = some p) :
    live n w o p = true ∧ p < n ∧ ∀ i, i < n → live n w o i = true → key w c i ≤ key w c p :=
  best_some n w h

/-- An unconstrained order is always served when the pool has weight. -/
theorem pick_free (c : Credits) (hW : 0 < total n w) : ∃ p, pick n w free c = some p := by
  cases h : pick n w free c with
  | some p => exact ⟨p, rfl⟩
  | none =>
    have : total n w = sumTo n (fun _ => 0) := by
      apply sumTo_congr
      intro i hi
      have := best_none n w h i hi
      simp [live, free, hi] at this
      omega
    rw [sumTo_const_zero] at this
    omega

/-! ### Credits -/

/-- Providers outside the routing set hold no credit, and credits sum to zero. -/
structure Balanced (c : Credits) : Prop where
  sum : sumTo n c = 0
  idle : ∀ i, w i = 0 → c i = 0

theorem balanced_zero : Balanced n w (fun _ => 0) := ⟨sumTo_const_zero n, fun _ _ => rfl⟩

theorem balanced_step {o c} (h : Balanced n w c) : Balanced n w (step n w o c) := by
  unfold step
  split
  · exact h
  · rename_i p hp
    have ⟨hl, hpn, _⟩ := pick_spec n w hp
    constructor
    · have : sumTo n (fun i => if i < n then key w c i - (if i = p then total n w else 0) else c i)
          = sumTo n (fun i => c i + w i - if i = p then total n w else 0) :=
        sumTo_congr (fun i hi => by simp [hi, key])
      rw [this, sumTo_sub, sumTo_add, sumTo_single n p _ hpn, h.sum, total]
      omega
    · intro i hi
      have hne : i ≠ p := by
        intro e; subst e; simp [live, hi] at hl
      simp [key, h.idle i hi, hi, hne]

/-- A buyer-side skip never reduces the skipped provider's credit. -/
theorem skip_keeps_credit {o : Order} {c i} (h : o i = false) : c i ≤ step n w o c i := by
  cases hp : pick n w o c with
  | none => simp [step, hp]
  | some p =>
    have hl := (pick_spec n w hp).1
    have hne : i ≠ p := by
      intro e; subst e; simp [live, h] at hl
    simp only [step, hp, hne, ite_false, key]
    split <;> omega

/-! ### Runs of orders, constrained or not -/

def run (c : Credits) : List Order → Credits
  | [] => c
  | o :: os => run (step n w o c) os

/-- Orders won by provider `i`. -/
def won (i : Nat) : Credits → List Order → Nat
  | _, [] => 0
  | c, o :: os => (if pick n w o c = some i then 1 else 0) + won i (step n w o c) os

/-- Orders served at all. -/
def served : Credits → List Order → Nat
  | _, [] => 0
  | c, o :: os => (if (pick n w o c).isSome then 1 else 0) + served (step n w o c) os

/-- Credit is exactly `weight * served - total * won`, whatever the constraints.
So from a fresh state a provider's shortfall from its share `served * w i / total`
is its credit divided by the total weight: skipped turns are deferred, and only
the credit outstanding at the end is lost. -/
theorem credit_eq (i : Nat) (hi : i < n) (os : List Order) (c : Credits) :
    run n w c os i = c i + w i * served n w c os - total n w * won n w i c os := by
  induction os generalizing c with
  | nil => simp [run, served, won]
  | cons o os ih =>
    simp only [run, served, won]
    rw [ih]
    cases hp : pick n w o c with
    | none => simp [step, hp]
    | some p =>
      have : step n w o c i = c i + w i - if i = p then total n w else 0 := by
        simp [step, hp, hi, key]
      rw [this]
      by_cases hip : i = p
      · subst hip
        simp only [Option.isSome_some, ite_true, Int.natCast_add, Int.natCast_one, Int.mul_add,
          Int.mul_one]
        omega
      · have : ¬ some p = some i := fun e => hip (Option.some.inj e).symm
        simp only [Option.isSome_some, hip, this, ite_true, ite_false, Int.natCast_add,
          Int.natCast_one, Int.natCast_zero, Int.zero_add, Int.mul_add, Int.mul_one]
        omega

/-- Shortfall at the end of an epoch: from fresh credits, whatever was skipped,
a provider whose outstanding credit is at most `k` total weights is at most `k`
orders short of its share of the orders served. The least such `k` is the credit
divided by the total weight, rounded up. -/
theorem shortfall_le (i : Nat) (hi : i < n) (os : List Order) (k : Int)
    (hk : run n w (fun _ => 0) os i ≤ k * total n w) :
    w i * served n w (fun _ => 0) os ≤ total n w * (won n w i (fun _ => 0) os + k) := by
  rw [credit_eq n w i hi, Int.mul_comm k] at hk
  rw [Int.mul_add]
  omega

/-! ### Skip-free histories -/

theorem winner_key_pos {c p} (hc : Balanced n w c) (hW : 0 < total n w)
    (hp : pick n w free c = some p) : 0 < key w c p := by
  have ⟨_, _, hmax⟩ := pick_spec n w hp
  apply Classical.byContradiction
  intro hneg
  have hsum : sumTo n (key w c) = total n w := by
    unfold key
    rw [sumTo_add, hc.sum, total]; omega
  have hle : sumTo n (key w c) ≤ sumTo n (fun _ => 0) := by
    apply sumTo_le
    intro i hi
    by_cases h0 : w i = 0
    · simp [key, h0, hc.idle i h0]
    · have := hmax i hi (by simp [live, free, hi]; omega)
      omega
  rw [hsum, sumTo_const_zero] at hle
  omega

/-- Credits after `k` unconstrained orders from `c`. -/
def after (c : Credits) : Nat → Credits
  | 0 => c
  | k + 1 => step n w free (after c k)

/-- Number of the `len` unconstrained orders starting at order `k` that go to a
provider in `mine`. -/
def wins (mine : Nat → Bool) (c : Credits) (k : Nat) : Nat → Nat
  | 0 => 0
  | len + 1 => wins mine c k len +
      if (pick n w free (after n w c (k + len))).any mine then 1 else 0

def only (i : Nat) : Nat → Bool := fun j => j == i

abbrev fresh : Credits := fun _ => 0

theorem after_balanced {c} (h : Balanced n w c) (k : Nat) : Balanced n w (after n w c k) := by
  induction k with
  | zero => exact h
  | succ k ih => exact balanced_step n w ih

theorem floor (hW : 0 < total n w) (k i : Nat) (hi : i < n) :
    -total n w < after n w fresh k i := by
  induction k generalizing i with
  | zero => show -total n w < 0; omega
  | succ k ih =>
    have hc : Balanced n w (after n w fresh k) := after_balanced n w (balanced_zero n w) k
    obtain ⟨q, hq⟩ := pick_free n w (after n w fresh k) hW
    have hkey := winner_key_pos n w hc hW hq
    simp only [after, step, hq, hi, ite_true]
    by_cases hiq : i = q
    · subst hiq
      simp only [ite_true]
      omega
    · simp only [hiq, ite_false, key]
      have := ih i hi
      omega

theorem after_eq (hW : 0 < total n w) (i : Nat) (hi : i < n) (k : Nat) :
    after n w fresh k i = w i * k - total n w * wins n w (only i) fresh 0 k := by
  induction k with
  | zero => show (0 : Int) = _; simp [wins]
  | succ k ih =>
    obtain ⟨q, hq⟩ := pick_free n w (after n w fresh k) hW
    simp only [after, step, hq, hi, ite_true, key, wins, Nat.zero_add, Option.any_some, only,
      beq_iff_eq, ih]
    by_cases hiq : i = q
    · subst hiq
      simp only [ite_true, Int.natCast_add, Int.natCast_one, Int.mul_add, Int.mul_one]
      omega
    · have : ¬ q = i := fun e => hiq e.symm
      simp only [hiq, this, ite_false, Nat.add_zero, Int.natCast_add, Int.natCast_one,
        Int.mul_add, Int.mul_one]
      omega

/-- In a skip-free history no provider is ever a whole order above its share. -/
theorem never_one_order_ahead (hW : 0 < total n w) (k i : Nat) (hi : i < n) :
    total n w * wins n w (only i) fresh 0 k < w i * k + total n w := by
  have hf := floor n w hW k i hi
  rw [after_eq n w hW i hi] at hf
  omega

theorem wins_total (hW : 0 < total n w) (k : Nat) :
    sumTo n (fun i => (wins n w (only i) fresh 0 k : Int)) = k := by
  induction k with
  | zero => simp [wins, sumTo_const_zero]
  | succ k ih =>
    obtain ⟨q, hq⟩ := pick_free n w (after n w fresh k) hW
    have hqn := (pick_spec n w hq).2.1
    have : sumTo n (fun i => (wins n w (only i) fresh 0 (k + 1) : Int)) =
        sumTo n (fun i => (wins n w (only i) fresh 0 k : Int) + if i = q then 1 else 0) := by
      apply sumTo_congr
      intro i _
      simp only [wins, Nat.zero_add, hq, Option.any_some, only, beq_iff_eq]
      by_cases h : q = i
      · simp [h]
      · simp [h, show i ≠ q from fun e => h e.symm]
    rw [this, sumTo_add, ih, sumTo_single n q _ hqn]
    omega

/-- After one cycle of `total` orders every provider has won exactly its weight
and the credits are fresh again. -/
theorem cycle (hW : 0 < total n w) (L : Nat) (hL : (L : Int) = total n w) :
    (∀ i, i < n → wins n w (only i) fresh 0 L = w i) ∧ after n w fresh L = fresh := by
  have hle : ∀ i, i < n → (wins n w (only i) fresh 0 L : Int) ≤ w i := by
    intro i hi
    have hf := never_one_order_ahead n w hW L i hi
    rw [hL] at hf
    apply Classical.byContradiction
    intro hlt
    have := Int.mul_le_mul_of_nonneg_left
      (show (w i : Int) + 1 ≤ wins n w (only i) fresh 0 L by omega) (Int.le_of_lt hW)
    rw [Int.mul_add, Int.mul_one, Int.mul_comm (total n w) (w i : Int)] at this
    omega
  have heq := eq_of_le_of_sumTo_eq hle (by rw [wins_total n w hW, hL]; rfl)
  refine ⟨fun i hi => Int.ofNat_inj.1 (heq i hi), funext fun i => ?_⟩
  by_cases hi : i < n
  · rw [after_eq n w hW i hi, heq i hi, hL, Int.mul_comm (total n w)]
    simp
  · have : ∀ k, after n w fresh k i = 0 := by
      intro k
      induction k with
      | zero => rfl
      | succ k ih =>
        cases hp : pick n w free (after n w fresh k) with
        | none => simpa [after, step, hp] using ih
        | some q => simpa [after, step, hp, hi] using ih
    exact this L

/-- Exact share: in a skip-free history, ANY window of `total` consecutive orders
gives provider `i` exactly `w i` of them. -/
theorem window_share (hW : 0 < total n w) (L : Nat) (hL : (L : Int) = total n w)
    (k i : Nat) (hi : i < n) : wins n w (only i) fresh k L = w i := by
  have ⟨hc, hz⟩ := cycle n w hW L hL
  have period : ∀ k, after n w fresh (k + L) = after n w fresh k := by
    intro k
    induction k with
    | zero => rw [Nat.zero_add, hz]; rfl
    | succ k ih => rw [Nat.add_right_comm]; simp only [after, ih]
  have shift : ∀ k len, wins n w (only i) fresh (k + 1) len +
      (if (pick n w free (after n w fresh k)).any (only i) then 1 else 0) =
      wins n w (only i) fresh k len +
      if (pick n w free (after n w fresh (k + len))).any (only i) then 1 else 0 := by
    intro k len
    induction len with
    | zero => simp [wins]
    | succ len ih =>
      simp only [wins]
      rw [show k + 1 + len = k + (len + 1) by omega]
      omega
  induction k with
  | zero => exact hc i hi
  | succ k ih =>
    have := shift k L
    rw [period] at this
    omega

/-! ### Steering without constraints

Unconstrained orders are identical, so the sequence of winners does not depend
on who sends them. A coalition `mine` that places `k` orders of its own before or
among `m` honest ones turns `m` positions into `m + k`. -/

theorem wins_extend (mine : Nat → Bool) (c : Credits) (m k : Nat) :
    wins n w mine c 0 (m + k) ≤ wins n w mine c 0 m + k := by
  induction k with
  | zero => simp
  | succ k ih =>
    rw [← Nat.add_assoc]
    simp only [wins]
    split <;> omega

/-- The coalition's gain: `price` for each extra order it serves, minus
`price + fee` for each order it places. It never exceeds `-k * fee`, from any
credit state, for any number of identities. -/
theorem steering_unprofitable (mine : Nat → Bool) (c : Credits) (price fee m k : Nat) :
    (price : Int) * (wins n w mine c 0 (m + k) - wins n w mine c 0 m) - (price + fee) * k
      ≤ -((fee : Int) * k) := by
  have h : (wins n w mine c 0 (m + k) : Int) - wins n w mine c 0 m ≤ k := by
    have := wins_extend n w mine c m k
    omega
  have := Int.mul_le_mul_of_nonneg_left h (Int.natCast_nonneg price)
  rw [Int.add_mul, Int.mul_comm (fee : Int)]
  omega

/-- With a non-zero fee, placing any order of one's own loses money. -/
theorem steering_loses (mine : Nat → Bool) (c : Credits) (price fee m k : Nat)
    (hf : 0 < fee) (hk : 0 < k) :
    (price : Int) * (wins n w mine c 0 (m + k) - wins n w mine c 0 m) - (price + fee) * k < 0 := by
  have := steering_unprofitable n w mine c price fee m k
  have := Int.mul_pos (show (0 : Int) < fee by omega) (show (0 : Int) < k by omega)
  omega

/-! ### Evaluation on stored credits, and limits of the statements above -/

/-- `step` on a stored list of credits, for evaluating long runs. -/
def stepList (o : Order) (l : List Int) : List Int :=
  (List.range n).map (step n w o (fun i => l.getD i 0))

def pickList (o : Order) (l : List Int) : Option Nat := pick n w o (fun i => l.getD i 0)

/-- Winners of a list of orders, from fresh credits. -/
def sequence (orders : List Order) : List (Option Nat) :=
  go (List.replicate n 0) orders
where go : List Int → List Order → List (Option Nat)
  | _, [] => []
  | l, o :: os => pickList n w o l :: go (stepList n w o l) os

-- 300 orders excluding provider 0, then 300 free ones: it still gets 200 of 600
#guard ((sequence 3 (fun _ => 1)
    (List.replicate 300 (fun i => i != 0) ++ List.replicate 300 free)).count (some 0)) = 200

/- A single burst can gain more than one order's price from moving the pointer:
weights 5,1,1; four honest orders starting one position in give provider 0 two
of them, and four positions later give it four. The four orders that move the
pointer cost more than that (`steering_unprofitable`). -/
def skewed : Nat → Nat := fun i => [5, 1, 1].getD i 0
#guard (((sequence 3 skewed (List.replicate 14 free)).drop 1).take 4).count (some 0) = 2
#guard (((sequence 3 skewed (List.replicate 14 free)).drop 5).take 4).count (some 0) = 4

/- The exact share does not carry across a change of the routing set: three equal
providers, one order, then provider 1 leaves. With the old credits kept, the next
two orders both go to provider 2. -/
#guard
  let before := stepList 3 (fun _ => 1) free [0, 0, 0]
  let w := fun i => if i = 1 then 0 else 1
  pickList 3 w free before = some 2 ∧ pickList 3 w free (stepList 3 w free before) = some 2

end Ether8.Swrr

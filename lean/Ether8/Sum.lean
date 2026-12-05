/-! Finite sums over the indices `0 .. n-1`. -/
namespace Ether8

def sumTo : Nat → (Nat → Int) → Int
  | 0, _ => 0
  | n + 1, f => sumTo n f + f n

@[simp] theorem sumTo_zero (f) : sumTo 0 f = 0 := rfl
@[simp] theorem sumTo_succ (n f) : sumTo (n + 1) f = sumTo n f + f n := rfl

theorem sumTo_congr {n f g} (h : ∀ i, i < n → f i = g i) : sumTo n f = sumTo n g := by
  induction n with
  | zero => rfl
  | succ n ih =>
    simp only [sumTo_succ]
    rw [ih (fun i hi => h i (by omega)), h n (by omega)]

theorem sumTo_add (n f g) : sumTo n (fun i => f i + g i) = sumTo n f + sumTo n g := by
  induction n with
  | zero => rfl
  | succ n ih => simp only [sumTo_succ, ih]; omega

theorem sumTo_sub (n f g) : sumTo n (fun i => f i - g i) = sumTo n f - sumTo n g := by
  induction n with
  | zero => rfl
  | succ n ih => simp only [sumTo_succ, ih]; omega

theorem sumTo_mul_right (n f) (k : Int) : sumTo n (fun i => f i * k) = sumTo n f * k := by
  induction n with
  | zero => simp
  | succ n ih => simp only [sumTo_succ, ih, Int.add_mul]

theorem sumTo_const_zero (n) : sumTo n (fun _ => 0) = 0 := by
  induction n with
  | zero => rfl
  | succ n ih => simp [ih]

theorem sumTo_le {n f g} (h : ∀ i, i < n → f i ≤ g i) : sumTo n f ≤ sumTo n g := by
  induction n with
  | zero => simp
  | succ n ih =>
    have := ih (fun i hi => h i (by omega))
    have := h n (by omega)
    simp only [sumTo_succ]; omega

theorem sumTo_nonneg {n f} (h : ∀ i, i < n → 0 ≤ f i) : 0 ≤ sumTo n f := by
  have := sumTo_le (n := n) (f := fun _ => 0) (g := f) h
  rwa [sumTo_const_zero] at this

/-- A sum with a single non-zero term. -/
theorem sumTo_single (n a : Nat) (x : Int) (h : a < n) :
    sumTo n (fun i => if i = a then x else 0) = x := by
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [sumTo_succ]
    by_cases hn : n = a
    · subst hn
      have : sumTo n (fun i => if i = n then x else 0) = sumTo n (fun _ => 0) :=
        sumTo_congr (fun i hi => by simp [show i ≠ n by omega])
      rw [this, sumTo_const_zero]; simp
    · rw [ih (by omega)]; simp [hn]

/-- If every term is at most its bound and the totals agree, every term equals its bound. -/
theorem eq_of_le_of_sumTo_eq {n f g} (h : ∀ i, i < n → f i ≤ g i)
    (heq : sumTo n f = sumTo n g) : ∀ i, i < n → f i = g i := by
  induction n with
  | zero => intro i hi; omega
  | succ n ih =>
    have hle := sumTo_le (n := n) (f := f) (g := g) (fun i hi => h i (by omega))
    have hn := h n (by omega)
    simp only [sumTo_succ] at heq
    intro i hi
    by_cases hin : i = n
    · subst hin; omega
    · exact ih (fun i hi => h i (by omega)) (by omega) i (by omega)

end Ether8

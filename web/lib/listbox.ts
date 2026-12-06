// The keyboard logic of the site's listbox (app/listbox.tsx), as pure functions so it is tested
// without a DOM. It follows the WAI-ARIA select-only combobox pattern: focus stays on the button,
// the active option is pointed at with aria-activedescendant, and nothing is chosen until Enter,
// Space, Tab or a click.

export type ListState = { open: boolean; active: number };
/** What a key does: the next state, whether to commit the active option, and whether the key was used. */
export type ListStep = ListState & { commit: boolean; handled: boolean };

const PAGE = 10;
const clamp = (i: number, count: number) => Math.max(0, Math.min(count - 1, i));

/**
 * One key press. `selected` is the committed option, where a closed list opens. Printable keys are
 * left to `typeahead`.
 */
export function listKey(state: ListState, key: string, count: number, selected: number, alt = false): ListStep {
  const step = (open: boolean, active: number, commit = false): ListStep => ({ open, active: clamp(active, count), commit, handled: true });
  const pass: ListStep = { ...state, commit: false, handled: false };
  if (count === 0) return pass;
  if (!state.open) {
    switch (key) {
      case "ArrowDown":
      case "ArrowUp":
      case "Enter":
      case " ":
        return step(true, selected);
      case "Home":
        return step(true, 0);
      case "End":
        return step(true, count - 1);
      default:
        return pass;
    }
  }
  switch (key) {
    case "ArrowDown":
      return step(true, state.active + 1);
    case "ArrowUp":
      // Alt+Up chooses and closes, as a native select does.
      return alt ? step(false, state.active, true) : step(true, state.active - 1);
    case "Home":
      return step(true, 0);
    case "End":
      return step(true, count - 1);
    case "PageDown":
      return step(true, state.active + PAGE);
    case "PageUp":
      return step(true, state.active - PAGE);
    case "Enter":
    case " ":
      return step(false, state.active, true);
    case "Tab":
      // Tab chooses the active option and lets focus move on.
      return { open: false, active: clamp(state.active, count), commit: true, handled: false };
    case "Escape":
      return step(false, selected);
    default:
      return pass;
  }
}

/** Whether a key is a printable character for type-ahead. */
export const printable = (key: string, ctrl = false, meta = false) => key.length === 1 && key !== " " && !ctrl && !meta;

/**
 * Type-ahead: the first option, from the one after `from`, whose label starts with `buffer`
 * (case-insensitive, wrapping). A buffer of one repeated letter cycles through the options that
 * start with it. -1 when nothing matches.
 */
export function typeahead(labels: string[], buffer: string, from: number): number {
  const n = labels.length;
  if (!n || !buffer) return -1;
  const b = buffer.toLowerCase();
  const same = [...b].every((c) => c === b[0]);
  const needle = same ? b[0] : b;
  // A longer buffer may still match the current option; a single (or repeated) letter moves on.
  const start = same ? from + 1 : from;
  for (let k = 0; k < n; k++) {
    const i = (((start + k) % n) + n) % n;
    if (labels[i].toLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

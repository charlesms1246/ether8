// Browser-only signals from the page to the background board: a keystroke pulse from the search
// bar, and the provider that holds the title of the answer on screen. The last target is kept, so
// a board that mounts after the answer still finds it.

export const BOARD_EVENT = "ether8:board";

export type BoardTarget = { holder: string; label: string | null };
export type BoardSignal = { kind: "pulse" } | { kind: "target"; target: BoardTarget | null };

let current: BoardTarget | null = null;

export const currentTarget = () => current;

export function signalBoard(signal: BoardSignal) {
  if (signal.kind === "target") current = signal.target;
  window.dispatchEvent(new CustomEvent<BoardSignal>(BOARD_EVENT, { detail: signal }));
}

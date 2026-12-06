"use client";

// A copy button for a snippet or the endpoint. The text stays selectable for anyone without
// JavaScript or clipboard access; the button only appears once it can work.
import { useState, useSyncExternalStore } from "react";

const noop = () => () => {};

export function CopyButton({ text, label, icon }: { text: string; label: string; /** A glyph in place of the word, where space is short. */ icon?: boolean }) {
  const can = useSyncExternalStore(noop, () => !!navigator.clipboard, () => false);
  const [done, setDone] = useState<"idle" | "copied" | "failed">("idle");
  if (!can) return null;
  return (
    <span className="copy">
      <button
        type="button"
        className={icon ? "button-quiet copy-button copy-icon" : "button-quiet copy-button"}
        aria-label={label}
        title={icon ? label : undefined}
        onClick={() =>
          navigator.clipboard.writeText(text).then(
            () => setDone("copied"),
            () => setDone("failed"),
          )
        }
      >
        {icon ? (
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
            {done === "copied" ? (
              <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            ) : (
              <g fill="none" stroke="currentColor" strokeWidth="1.4">
                <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
                <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
              </g>
            )}
          </svg>
        ) : done === "copied" ? (
          "Copied"
        ) : (
          "Copy"
        )}
      </button>
      <span className="sr-only" role="status">
        {done === "copied" ? "Copied" : done === "failed" ? "Copy failed; select the text instead" : ""}
      </span>
    </span>
  );
}

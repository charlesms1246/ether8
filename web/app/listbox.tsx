"use client";

// A small select styled to the site: a button and a popup listbox (the WAI-ARIA select-only
// combobox). Arrows, Home, End, Page keys, Enter, Space, Escape, Tab and type-ahead; a click
// outside closes it. Before hydration, and with JavaScript off, a plain native select with the same
// name and options is rendered instead, so a form still submits it.
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { listKey, printable, typeahead } from "@/lib/listbox";

export type Option = { value: string; label: string };

const noop = () => () => {};

export function Listbox({
  id,
  name,
  label,
  options,
  value,
  onChange,
  disabled,
  className,
}: {
  id: string;
  /** The form field name; a hidden input carries the value once hydrated. */
  name?: string;
  /** The accessible name (not shown). */
  label: string;
  options: Option[];
  value: string;
  onChange: (value: string) => void;
  /** Disabled while unhydrated by default, for state that only lives on the client. */
  disabled?: boolean;
  className?: string;
}) {
  const hydrated = useSyncExternalStore(noop, () => true, () => false);
  const base = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const selected = Math.max(0, options.findIndex((o) => o.value === value));
  const [state, setState] = useState({ open: false, active: selected });
  const typed = useRef({ buffer: "", at: 0 });
  const optionId = (i: number) => `${base}-opt-${i}`;
  const labelId = `${base}-label`;

  // A click or tap outside closes it without choosing.
  useEffect(() => {
    if (!state.open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setState({ open: false, active: selected });
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [state.open, selected]);

  // The active option stays in view.
  useEffect(() => {
    if (state.open) list.current?.querySelector(`#${CSS.escape(optionId(state.active))}`)?.scrollIntoView({ block: "nearest" });
  });

  const choose = (i: number) => {
    setState({ open: false, active: i });
    if (options[i] && options[i].value !== value) onChange(options[i].value);
  };

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (printable(e.key, e.ctrlKey, e.metaKey)) {
      const now = e.timeStamp;
      typed.current = { buffer: now - typed.current.at > 600 ? e.key : typed.current.buffer + e.key, at: now };
      const i = typeahead(options.map((o) => o.label), typed.current.buffer, state.open ? state.active : selected);
      if (i >= 0) {
        e.preventDefault();
        if (state.open) setState({ open: true, active: i });
        else choose(i); // closed: moves the choice, as a native select does
      }
      return;
    }
    const step = listKey(state, e.key, options.length, selected, e.altKey);
    if (step.handled) e.preventDefault();
    if (step.commit) choose(step.active);
    else if (step.open !== state.open || step.active !== state.active) setState({ open: step.open, active: step.active });
  };

  if (!hydrated) {
    return (
      <>
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <select id={id} name={name} defaultValue={value} disabled={disabled ?? !name} className={`listbox-native ${className ?? ""}`}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </>
    );
  }

  return (
    <div ref={root} className={`listbox ${className ?? ""}`}>
      <span id={labelId} className="sr-only">
        {label}
      </span>
      {name ? <input type="hidden" name={name} value={value} /> : null}
      <button
        ref={button}
        id={id}
        type="button"
        role="combobox"
        className="listbox-button"
        aria-labelledby={`${labelId} ${id}`}
        aria-haspopup="listbox"
        aria-expanded={state.open}
        aria-controls={`${base}-list`}
        aria-activedescendant={state.open ? optionId(state.active) : undefined}
        disabled={disabled}
        onClick={() => setState((s) => ({ open: !s.open, active: selected }))}
        onKeyDown={onKey}
        onBlur={(e) => {
          if (!root.current?.contains(e.relatedTarget as Node)) setState((s) => (s.open ? { open: false, active: selected } : s));
        }}
      >
        <span className="listbox-value">{options[selected]?.label ?? ""}</span>
        <svg className="listbox-caret" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <ul ref={list} id={`${base}-list`} role="listbox" aria-labelledby={labelId} className="listbox-popup" hidden={!state.open} tabIndex={-1}>
        {options.map((o, i) => (
          <li
            key={o.value}
            id={optionId(i)}
            role="option"
            aria-selected={i === selected}
            className={i === state.active ? "listbox-option active" : "listbox-option"}
            // Keeps focus on the button, so the click does not blur and close the list first.
            onPointerDown={(e) => e.preventDefault()}
            onPointerEnter={() => setState((s) => ({ ...s, active: i }))}
            onClick={() => {
              choose(i);
              button.current?.focus();
            }}
          >
            {o.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

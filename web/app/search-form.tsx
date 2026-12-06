"use client";

import { DICTIONARY } from "@ether8/names";
import Form from "next/form";
import Link from "next/link";
import { type FormEvent, useRef, useState } from "react";
import { ask } from "@/lib/ask/ask.ts";
import { AskError, MAX_NEED, providerName } from "@/lib/ask/providers.ts";
import { forgetKey, saveSettings, setAskOn, useAskState } from "@/lib/ask/store.ts";
import { AskSheet } from "./ask-sheet";

type Asked =
  | { status: "idle" }
  | { status: "asking"; by: string }
  | { status: "done"; by: string; names: string[] }
  | { status: "error"; message: string };

// Submits to /?q=…, so every answer has a shareable URL. next/form navigates on the client when
// JavaScript is there and falls back to a plain GET form when it is not. With Ask on (and a key
// stored in this browser), submitting asks the visitor's model for names instead; a suggestion
// is only a link to the same deterministic search. The model's text is never rendered: only
// names that the grammar reads are shown, as plain text.
export function SearchForm({ defaultValue }: { defaultValue?: string }) {
  const { settings, remembered, on } = useAskState();
  const [sheet, setSheet] = useState(false);
  const [asked, setAsked] = useState<Asked>({ status: "idle" });
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);

  // Focus goes back to the toggle once the sheet has closed (the page is inert while it is open).
  const closeSheet = () => {
    setSheet(false);
    requestAnimationFrame(() => toggle.current?.focus());
  };

  const forget = () => {
    pending.current?.abort();
    forgetKey();
    setAsked({ status: "idle" });
  };

  const onToggle = () => {
    if (on) {
      pending.current?.abort();
      setAsked({ status: "idle" });
      setAskOn(false);
    } else if (settings) setAskOn(true);
    else setSheet(true);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    if (!on || !settings) return; // plain search, unchanged
    event.preventDefault();
    const need = String(new FormData(event.currentTarget).get("q") ?? "").trim();
    if (!need) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const by = providerName(settings);
    setAsked({ status: "asking", by });
    try {
      const names = await ask(settings, need, controller.signal);
      if (!controller.signal.aborted) setAsked({ status: "done", by, names });
    } catch (error) {
      if (controller.signal.aborted) return;
      setAsked({
        status: "error",
        message: error instanceof AskError ? error.message : `Asking ${by} failed. No suggestions were made.`,
      });
    }
  };

  return (
    <>
      <Form action="/" role="search" onSubmit={onSubmit}>
        <label htmlFor="q" className="sr-only">
          {on ? "Name to resolve, or what you need" : "Name to resolve"}
        </label>
        <div className="search-box">
          <input
            id="q"
            name="q"
            type="search"
            required
            maxLength={on ? MAX_NEED : 255}
            defaultValue={defaultValue}
            placeholder={on ? "best.swap-eth-usd, or describe what you need" : "best.swap-eth-usd"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby="q-scope"
          />
          <button
            ref={toggle}
            type="button"
            className="ask-toggle"
            aria-pressed={on}
            onClick={onToggle}
            title={on ? "Ask is on: your own model suggests names" : "Ask: let your own model suggest names"}
          >
            Ask
          </button>
          <button type="submit" className="button">
            {on ? "Ask" : "Resolve"}
          </button>
        </div>
        <p id="q-scope" className="scope">
          Names under <span className="name">{DICTIONARY.root}</span>, resolved live on Sepolia through ENSv2. Misspellings are fine.
        </p>
        {on && settings ? (
          <p className="scope ask-status">
            Ask uses {providerName(settings)} ({settings.model}) with your key, from this browser.{" "}
            <button type="button" className="link-button" onClick={() => setSheet(true)}>
              Change
            </button>{" "}
            <button type="button" className="link-button" onClick={forget}>
              Forget key
            </button>
          </p>
        ) : null}
      </Form>

      <div className="ask-result" aria-live="polite">
        {asked.status === "asking" ? <p className="scope">Asking {asked.by}…</p> : null}
        {asked.status === "error" ? <p className="ask-error">{asked.message}</p> : null}
        {asked.status === "done" && asked.names.length === 0 ? (
          <p className="scope">{asked.by} proposed no name the grammar reads. Try other words, or type a name.</p>
        ) : null}
        {asked.status === "done" && asked.names.length > 0 ? (
          <>
            <p className="scope">Suggested by {asked.by}</p>
            <ul className="chips" aria-label={`Names suggested by ${asked.by}`}>
              {asked.names.map((name) => (
                <li key={name}>
                  <Link className="chip name" href={`/?q=${encodeURIComponent(name)}`} onClick={() => setAsked({ status: "idle" })}>
                    {name}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>

      {sheet ? (
        <AskSheet
          initial={settings}
          remembered={remembered}
          onClose={closeSheet}
          onSave={(next, remember) => {
            saveSettings(next, remember);
            setAsked({ status: "idle" });
            closeSheet();
          }}
          onForget={() => {
            forget();
            closeSheet();
          }}
        />
      ) : null}
    </>
  );
}

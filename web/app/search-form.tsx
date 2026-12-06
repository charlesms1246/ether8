"use client";

import { DICTIONARY, parseName } from "@ether8/names";
import Form from "next/form";
import Link from "next/link";
import { type FormEvent, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { ask } from "@/lib/ask/ask.ts";
import { AskError, MAX_NEED, providerName } from "@/lib/ask/providers.ts";
import { forgetKey, saveSettings, setAskOn, useAskState } from "@/lib/ask/store.ts";
import { signalBoard } from "@/lib/board-signal";
import { intentsOn, onChain } from "@/lib/scope";
import { AskSheet } from "./ask-sheet";
import { Listbox } from "./listbox";
import { useScope } from "./scope-context";

type Asked =
  | { status: "idle" }
  | { status: "asking"; by: string }
  | { status: "done"; by: string; names: string[]; hidden: number }
  | { status: "error"; message: string };

// Submits to /?q=…, so every answer has a shareable URL. next/form navigates on the client when
// JavaScript is there and falls back to a plain GET form when it is not. With Ask on (and a key
// stored in this browser), submitting asks the visitor's model for names instead; a suggestion
// is only a link to the same deterministic search. The model's text is never rendered: only
// names that the grammar reads are shown, as plain text. The chain selector narrows the quick cards
// and Ask's suggestions to intents served on that chain; it never changes how a name resolves.
const intentOf = (name: string) => {
  const parsed = parseName(name);
  return parsed.match ? parsed.intent : null;
};

/** While a client navigation to /?q=… renders on the server; the page itself blocks until the answer is read. */
function Pending() {
  const { pending, data } = useFormStatus();
  const q = String(data?.get("q") ?? "").trim().slice(0, 80);
  return (
    <div role="status" aria-live="polite">
      {pending && q ? <p className="scope">Reading {q} from Sepolia…</p> : null}
    </div>
  );
}

export function SearchForm({ defaultValue }: { defaultValue?: string }) {
  const { settings, remembered, on } = useAskState();
  const [sheet, setSheet] = useState(false);
  const [asked, setAsked] = useState<Asked>({ status: "idle" });
  const [empty, setEmpty] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);
  const { scope, chain, setChain } = useScope();
  const chains = scope?.ok ? scope.chains : [];
  const chainName = chain === "all" ? null : (chains.find((c) => c.id === chain)?.name ?? `chain ${chain}`);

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
    const need = String(new FormData(event.currentTarget).get("q") ?? "").trim();
    // Our own check, in place of the browser's bubble: an empty bar says what to type, under it.
    if (!need) {
      event.preventDefault();
      setEmpty(true);
      event.currentTarget.querySelector<HTMLInputElement>("#q")?.focus();
      return;
    }
    if (!on || !settings) return; // plain search, unchanged
    event.preventDefault();
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const by = providerName(settings);
    setAsked({ status: "asking", by });
    try {
      const names = await ask(settings, need, controller.signal);
      const kept = onChain(names, intentOf, chain === "all" ? null : intentsOn(scope, chain));
      if (!controller.signal.aborted) setAsked({ status: "done", by, names: kept, hidden: names.length - kept.length });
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
      <Form action="/" role="search" onSubmit={onSubmit} noValidate>
        <label htmlFor="q" className="sr-only">
          {on ? "Name to resolve, or what you need" : "Name to resolve"}
        </label>
        <div className="search-box">
          <input
            id="q"
            name="q"
            type="search"
            maxLength={on ? MAX_NEED : 255}
            defaultValue={defaultValue}
            placeholder={on ? "best.swap-eth-usd, or describe what you need" : "best.swap-eth-usd"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={empty || undefined}
            aria-describedby={empty ? "q-error q-scope" : "q-scope"}
            onInput={() => setEmpty(false)}
            onKeyDown={(e) => {
              if (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete") signalBoard({ kind: "pulse" });
            }}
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
          {/* Client state only: without JavaScript it stays on All chains and is disabled. */}
          <Listbox
            id="q-chain"
            label="Chain the service runs on"
            className="chain-select"
            options={[{ value: "all", label: "All chains" }, ...chains.map((c) => ({ value: String(c.id), label: c.name }))]}
            value={chain === "all" ? "all" : String(chain)}
            onChange={(v) => setChain(v === "all" ? "all" : Number(v))}
          />
          <button type="submit" className="go" aria-label={on ? "Ask" : "Resolve"} title={on ? "Ask" : "Resolve"}>
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
              <path d="M4 10h11m-4.5-4.5L15 10l-4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
        {empty ? (
          <p id="q-error" className="field-error" role="alert">
            Type a name, for example <span className="name">best.swap-eth-usd</span>
          </p>
        ) : null}
        <p id="q-scope" className="scope">
          Names under <span className="name">{DICTIONARY.root}</span>, resolved live on Sepolia through ENSv2. Misspellings are fine.
          {chainName ? ` Suggestions are limited to services on ${chainName}; resolution is unchanged.` : null}
        </p>
        <Pending />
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
        {asked.status === "done" && asked.names.length === 0 && asked.hidden === 0 ? (
          <p className="scope">{asked.by} proposed no name the grammar reads. Try other words, or type a name.</p>
        ) : null}
        {asked.status === "done" && asked.hidden > 0 ? (
          <p className="scope">
            {asked.hidden} suggested {asked.hidden === 1 ? "name is" : "names are"} hidden: not served on {chainName}.
          </p>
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

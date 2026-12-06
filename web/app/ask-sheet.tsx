"use client";

// The Ask settings sheet: a modal <dialog> (the page behind it is inert), labelled by its heading,
// closed by Esc, with Tab kept inside it. Mounted only while open, so it starts from what is stored.
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { type AskSettings, PROVIDERS, PROVIDER_IDS, type ProviderId, checkSettings } from "@/lib/ask/providers.ts";

export function AskSheet({
  initial,
  remembered,
  onSave,
  onForget,
  onClose,
}: {
  initial: AskSettings | null;
  remembered: boolean;
  onSave: (settings: AskSettings, remember: boolean) => void;
  onForget: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [provider, setProvider] = useState<ProviderId>(initial?.provider ?? "anthropic");
  const [model, setModel] = useState(initial?.model ?? PROVIDERS.anthropic.defaultModel);
  const [key, setKey] = useState(initial?.key ?? "");
  const [baseURL, setBaseURL] = useState(initial?.baseURL ?? "");
  const [remember, setRemember] = useState(remembered);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  const choose = (next: ProviderId) => {
    // A model left at the old provider's default follows the provider; a typed one is kept.
    if (!model.trim() || model === PROVIDERS[provider].defaultModel) setModel(PROVIDERS[next].defaultModel);
    setProvider(next);
    setProblem(null);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const settings: AskSettings = { provider, model: model.trim(), key: key.trim(), ...(provider === "custom" ? { baseURL: baseURL.trim() } : {}) };
    const why = checkSettings(settings);
    if (why) return setProblem(why);
    onSave(settings, remember);
  };

  // Keep Tab inside the sheet (showModal already makes the page inert; this also wraps the ends).
  const trap = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Tab") return;
    const focusable = [...(ref.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled]), a[href]") ?? [])].filter(
      (element) => !(element instanceof HTMLInputElement && element.type === "radio" && !element.checked),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const chosen = PROVIDERS[provider];
  const where = chosen.baseURL ? new URL(chosen.baseURL).host : "the endpoint you enter";

  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-note`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={trap}
    >
      <form onSubmit={submit} noValidate>
        <h2 id={`${id}-title`}>Ask with your own model</h2>
        <p id={`${id}-note`} className="sheet-note">
          Your key stays in this browser and is sent only to {where}. Ether8&apos;s server never sees it and makes no model calls. The model only
          suggests names; the resolver decides.
        </p>

        <fieldset className="sheet-providers">
          <legend>Provider</legend>
          {PROVIDER_IDS.map((option) => (
            <label key={option} className="sheet-choice">
              <input type="radio" name="provider" value={option} checked={provider === option} onChange={() => choose(option)} />
              {PROVIDERS[option].label}
            </label>
          ))}
        </fieldset>

        {provider === "custom" ? (
          <div className="sheet-field">
            <label htmlFor={`${id}-base`}>OpenAI-compatible base URL</label>
            <input
              id={`${id}-base`}
              type="url"
              inputMode="url"
              value={baseURL}
              onChange={(event) => setBaseURL(event.target.value)}
              placeholder="http://localhost:11434/v1"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={`${id}-base-hint`}
            />
            <p id={`${id}-base-hint`} className="sheet-hint">
              Calls go to &lt;base&gt;/chat/completions. Localhost works as is; any other origin must be added to this site&apos;s CSP (ASK_CONNECT_ORIGINS)
              and must allow it in CORS.
            </p>
          </div>
        ) : null}

        <div className="sheet-field">
          <label htmlFor={`${id}-key`}>{chosen.label} key</label>
          <input
            id={`${id}-key`}
            type="password"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder={chosen.keyPlaceholder}
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        <div className="sheet-field">
          <label htmlFor={`${id}-model`}>Model</label>
          <input
            id={`${id}-model`}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder={chosen.defaultModel || "model id"}
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        <label className="sheet-choice">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          Remember on this device
        </label>

        <p className="sheet-problem" role="alert">
          {problem}
        </p>

        <div className="sheet-actions">
          {initial ? (
            <button type="button" className="button-quiet" onClick={onForget}>
              Forget key
            </button>
          ) : null}
          <span className="sheet-spacer" />
          <button type="button" className="button-quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button">
            Save and turn on Ask
          </button>
        </div>
      </form>
    </dialog>
  );
}

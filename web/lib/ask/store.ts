// Where Ask keeps the visitor's provider, model and key: this browser only. sessionStorage by
// default (gone when the tab closes); localStorage only after "remember on this device". Nothing
// here is ever sent to this site's server.
import { useSyncExternalStore } from "react";
import { type AskSettings, PROVIDERS } from "./providers.ts";

const SETTINGS = "ether8.ask.settings";
const ON = "ether8.ask.on";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function read(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null; // storage disabled: Ask simply stays off
  }
}

// A string snapshot keeps useSyncExternalStore's identity check cheap and stable.
function snapshot(): string {
  return JSON.stringify([read(localStorage, SETTINGS), read(sessionStorage, SETTINGS), read(sessionStorage, ON)]);
}

function parse(raw: string | null): AskSettings | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as AskSettings;
    if (!PROVIDERS[value.provider] || typeof value.model !== "string" || typeof value.key !== "string") return null;
    return value;
  } catch {
    return null;
  }
}

export type AskState = { settings: AskSettings | null; remembered: boolean; on: boolean };

const OFF: AskState = { settings: null, remembered: false, on: false };
let cache: { raw: string; state: AskState } | null = null;

function state(): AskState {
  const raw = snapshot();
  if (cache?.raw !== raw) {
    const [local, session, on] = JSON.parse(raw) as (string | null)[];
    const settings = parse(session) ?? parse(local);
    cache = { raw, state: { settings, remembered: parse(local) !== null, on: on === "1" && settings !== null } };
  }
  return cache.state;
}

/** Ask's stored state; the server render (and storage being unavailable) reads as off. */
export function useAskState(): AskState {
  return useSyncExternalStore(subscribe, state, () => OFF);
}

function write(action: () => void) {
  try {
    action();
  } catch {
    // Quota or disabled storage: the in-memory UI still reflects what the visitor chose.
  }
  notify();
}

export function saveSettings(settings: AskSettings, remember: boolean) {
  write(() => {
    const raw = JSON.stringify(settings);
    sessionStorage.setItem(SETTINGS, raw);
    if (remember) localStorage.setItem(SETTINGS, raw);
    else localStorage.removeItem(SETTINGS);
    sessionStorage.setItem(ON, "1");
  });
}

export function setAskOn(on: boolean) {
  write(() => (on ? sessionStorage.setItem(ON, "1") : sessionStorage.removeItem(ON)));
}

/** Removes the key and settings from both storages and turns Ask off. */
export function forgetKey() {
  write(() => {
    sessionStorage.removeItem(SETTINGS);
    sessionStorage.removeItem(ON);
    localStorage.removeItem(SETTINGS);
  });
}

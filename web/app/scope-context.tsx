"use client";

// The search page's shared client state: the chain the visitor picked and the scope read from
// chain. The scope arrives from a server component (ScopeFeed) once its reads finish.
import { type ReactNode, createContext, use, useEffect, useMemo, useState } from "react";
import type { ChainChoice, Scope } from "@/lib/scope";

type ScopeState = { scope: Scope | null; chain: ChainChoice; setChain: (c: ChainChoice) => void; setScope: (s: Scope) => void };

const ScopeContext = createContext<ScopeState | null>(null);

export function ScopeProvider({ children }: { children: ReactNode }) {
  const [scope, setScope] = useState<Scope | null>(null);
  const [chain, setChain] = useState<ChainChoice>("all");
  const value = useMemo(() => ({ scope, chain, setChain, setScope }), [scope, chain]);
  return <ScopeContext value={value}>{children}</ScopeContext>;
}

export function useScope(): ScopeState {
  const state = use(ScopeContext);
  if (!state) throw new Error("useScope outside ScopeProvider");
  return state;
}

/** Hands the server's scope to the page's client state. Renders nothing. */
export function ScopeFeed({ scope }: { scope: Scope }) {
  const { setScope } = useScope();
  useEffect(() => setScope(scope), [scope, setScope]);
  return null;
}

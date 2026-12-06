// What the search page offers before anything is typed: the live intents, the chains their
// providers serve, and the quick cards. Pure, so the browser and the tests use the same rules.
//
// Chain scope: the published dictionary (v2) has no chain field yet. The one chain fact on record
// is ENSIP-28: a provider lists its accounts per chain under `accounts[<chainId>]`, with a proof
// for each. So an intent's chains are the chains on which at least one of its member providers has
// a verified account. The site reads those lists for its own chain only (Sepolia), so today the
// options can only be that chain; a wider dictionary or more account lists widen them, with no
// change here.

export type ScopeChain = { id: number; name: string };

export type ScopeIntent = {
  intent: string;
  action: string;
  /** Chain ids on which a member provider has a verified ENSIP-28 account. */
  chains: number[];
};

export type Scope =
  | { ok: true; root: string; defaultQualifier: string; chains: ScopeChain[]; intents: ScopeIntent[]; providersNote: string | null }
  | { ok: false; reason: string };

/** The inputs: the live intents of the tree and each provider's intents and verified chains. */
export function deriveScope(input: {
  root: string;
  defaultQualifier: string;
  intents: string[];
  providers: { intents: string[]; verifiedChains: number[] }[] | null;
  providersNote: string | null;
  chainNames: Record<number, string>;
}): Scope {
  const intents = [...input.intents].sort().map((intent): ScopeIntent => {
    const chains = new Set<number>();
    for (const p of input.providers ?? []) if (p.intents.includes(intent)) for (const c of p.verifiedChains) chains.add(c);
    return { intent, action: intent.split("-")[0], chains: [...chains].sort((a, b) => a - b) };
  });
  const ids = [...new Set(intents.flatMap((i) => i.chains))].sort((a, b) => a - b);
  return {
    ok: true,
    root: input.root,
    defaultQualifier: input.defaultQualifier,
    chains: ids.map((id) => ({ id, name: input.chainNames[id] ?? `chain ${id}` })),
    intents,
    providersNote: input.providersNote,
  };
}

/** "all", or a chain id as the selector's value. */
export type ChainChoice = "all" | number;

export function intentsOn(scope: Scope | null, chain: ChainChoice): ScopeIntent[] | null {
  if (!scope?.ok) return null;
  return chain === "all" ? scope.intents : scope.intents.filter((i) => i.chains.includes(chain));
}

/**
 * The quick cards. Which three actions to offer is a layout choice (the user's mock: swap, trade,
 * bridge); whether each one exists, and the name it runs, comes from the dictionary and the tree.
 */
export const QUICK_ACTIONS = ["swap", "trade", "bridge"] as const;

export type QuickCard =
  | { word: string; state: "live"; intent: string; name: string }
  | { word: string; state: "not_indexed" }
  | { word: string; state: "not_in_dictionary" };

export function quickCards(
  actions: Record<string, { synonyms: string[] }>,
  intents: ScopeIntent[],
  root: string,
  qualifier: string,
): QuickCard[] {
  return QUICK_ACTIONS.map((word): QuickCard => {
    const action = Object.entries(actions).find(([name, a]) => name === word || a.synonyms.includes(word))?.[0];
    if (!action) return { word, state: "not_in_dictionary" };
    // The first live intent of the action, in canonical order, so the card is stable.
    const intent = intents.find((i) => i.action === action)?.intent;
    if (!intent) return { word, state: "not_indexed" };
    return { word, state: "live", intent, name: `${qualifier}.${intent}.${root}` };
  });
}

/** Ask suggestions kept on a chain: only names whose intent is served there. */
export function onChain(names: string[], intentOf: (name: string) => string | null, allowed: ScopeIntent[] | null): string[] {
  if (!allowed) return names;
  const keep = new Set(allowed.map((i) => i.intent));
  return names.filter((name) => {
    const intent = intentOf(name);
    return intent !== null && keep.has(intent);
  });
}

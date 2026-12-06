// Reads the search page's scope from chain (the tree's live intents and the providers' verified
// account chains) and hands it to the page: to the chain selector and Ask through ScopeFeed, and,
// on the empty page, as the quick cards.
import { DICTIONARY } from "@ether8/names";
import { CHAIN } from "@/lib/chain";
import { liveProviderAccounts, liveTree } from "@/lib/live";
import { type Scope, deriveScope } from "@/lib/scope";
import { QuickCards } from "./quick-cards";
import { ScopeFeed } from "./scope-context";
import { Unavailable } from "./ui";

async function readScope(): Promise<Scope> {
  const tree = await liveTree();
  if (!tree.ok) return { ok: false, reason: tree.error };
  const providers = await liveProviderAccounts();
  return deriveScope({
    root: tree.value.rootName,
    defaultQualifier: DICTIONARY.defaultQualifier,
    intents: tree.value.intents.map((i) => i.intent),
    // Only `accounts[<this chain>]` is read (lib/providers.ts), so a verified account means this chain.
    providers: providers.ok
      ? providers.value.providers.map((p) => ({ intents: p.intents, verifiedChains: p.accounts.some((a) => a.verified) ? [CHAIN.id] : [] }))
      : null,
    providersNote: providers.ok ? null : `chain scope unavailable: ${providers.error}`,
    chainNames: { [CHAIN.id]: CHAIN.name },
  });
}

export async function ScopeLoader({ cards }: { cards: boolean }) {
  const scope = await readScope();
  if (!scope.ok) return cards ? <Unavailable what="Quick searches" reason={scope.reason} /> : null;
  return (
    <>
      <ScopeFeed scope={scope} />
      {cards ? <QuickCards scope={scope} /> : null}
      {cards && scope.providersNote ? <p className="scope">{scope.providersNote}</p> : null}
    </>
  );
}

export function QuickCardsLoading() {
  return (
    <p role="status" className="quick-loading muted">
      Reading the live intents from Sepolia…
    </p>
  );
}

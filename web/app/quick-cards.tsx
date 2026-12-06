"use client";

// Quick cards under the search bar. Rendered on the server with every chain, so they work as plain
// links without JavaScript; with it, they follow the chain selector.
import { DICTIONARY } from "@ether8/names";
import Link from "next/link";
import { type QuickCard, type Scope, intentsOn, quickCards } from "@/lib/scope";
import { useScope } from "./scope-context";

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function QuickCards({ scope }: { scope: Extract<Scope, { ok: true }> }) {
  const { chain } = useScope();
  const intents = intentsOn(scope, chain) ?? [];
  const where = chain === "all" ? "" : ` on ${scope.chains.find((c) => c.id === chain)?.name ?? `chain ${chain}`}`;
  const cards = quickCards(DICTIONARY.actions, intents, scope.root, scope.defaultQualifier);
  return (
    <nav aria-label="Quick searches" className="quick">
      <ul>
        {cards.map((card) => (
          <li key={card.word}>
            <Card card={card} where={where} root={scope.root} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Card({ card, where, root }: { card: QuickCard; where: string; root: string }) {
  if (card.state === "live") {
    const short = card.name.slice(0, -(root.length + 1));
    return (
      <Link className="quick-card" href={`/?q=${encodeURIComponent(card.name)}`}>
        <span className="quick-word">{cap(card.word)}</span>
        <span className="quick-name name">{short}</span>
      </Link>
    );
  }
  const why =
    card.state === "not_indexed"
      ? `Not indexed yet: no live ${card.word} intent${where}.`
      : `Not indexed yet: “${card.word}” is not in the dictionary.`;
  const id = `quick-${card.word}-why`;
  return (
    // Disabled but still focusable, so the reason is found by keyboard and screen readers too.
    <a className="quick-card is-off" role="link" aria-disabled="true" tabIndex={0} aria-describedby={id}>
      <span className="quick-word">{cap(card.word)}</span>
      <span id={id} className="quick-why">
        {why}
      </span>
    </a>
  );
}

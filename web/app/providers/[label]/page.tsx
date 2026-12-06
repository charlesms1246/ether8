// The provider console (W2/W11): one provider's standing, market, records check and signals,
// each read live and each failing on its own. Server-rendered, so it reads without JavaScript.
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { liveProviders, liveTree } from "@/lib/live";
import { Addr, Badge, Loading, Unavailable } from "../../ui";
import { MarketSection, RecordsSection, SignalsSection, StandingSection } from "./sections";

export const maxDuration = 30;
/**
 * The shared nav reads usePathname outside Suspense, which a dynamic segment cannot prerender; this
 * page is read per request anyway, so it may block instead of changing the layout for every page.
 */
export const instant = false;

export async function generateMetadata({ params }: PageProps<"/providers/[label]">): Promise<Metadata> {
  const { label } = await params;
  return { title: `Ether8: ${label.slice(0, 64)}, provider console` };
}

const NAV = [
  ["standing", "Standing"],
  ["market", "Market"],
  ["records", "Records check"],
  ["signals", "Signals"],
] as const;

export default function ProviderConsole({ params }: PageProps<"/providers/[label]">) {
  return (
    <div className="page console">
      <Suspense fallback={<SectionLoading what="the provider" />}>
        <Body params={params} />
      </Suspense>
    </div>
  );
}

async function Body({ params }: Pick<PageProps<"/providers/[label]">, "params">) {
  const { label } = await params;
  const [tree, providers] = await Promise.all([liveTree(), liveProviders()]);
  if (!tree.ok) return <Unavailable what="Provider console" reason={tree.error} />;
  if (!providers.ok) return <Unavailable what="Provider console" reason={providers.error} />;
  // Only a label some provider claimed (ProviderBook Claimed events) is read further.
  const p = providers.value.providers.find((x) => x.label === label);
  if (!p) {
    const known = providers.value.providers.flatMap((x) => (x.label ? [x.label] : []));
    return (
      <header className="page-head">
        <h1>No provider named {label.slice(0, 64)}</h1>
        <p>
          No active provider in the ProviderBook claimed this label ({providers.value.labelSource}).
          {known.length ? " Providers with a console: " : null}
          {known.map((k, i) => (
            <span key={k}>
              {i ? ", " : null}
              <Link className="mono" href={`/providers/${k}`}>
                {k}
              </Link>
            </span>
          ))}
        </p>
      </header>
    );
  }
  return (
    <>
      <header className="page-head console-head">
        <p className="console-kind">Provider console</p>
        <h1 className="mono">{p.name}</h1>
        <p>
          <Addr address={p.address} /> <Badge tone={p.status === "claimed" ? "good" : "neutral"}>{p.status}</Badge>{" "}
          <span className="muted small">
            joined epoch {p.joinedEpoch.toString()}
            {p.cluster ? `, cluster ${p.cluster}` : ""}; intents {p.intents.length ? p.intents.join(", ") : "none"}
          </span>
        </p>
      </header>
      <nav aria-label="Console sections" className="section-nav">
        <ul>
          {NAV.map(([id, text]) => (
            <li key={id}>
              <a href={`#${id}`}>{text}</a>
            </li>
          ))}
        </ul>
      </nav>
      <Suspense fallback={<SectionLoading what="titles and scores" />}>
        <StandingSection provider={p.address} />
      </Suspense>
      <Suspense fallback={<SectionLoading what="RouteHook bonds and orders" />}>
        <MarketSection provider={p.address} />
      </Suspense>
      <Suspense fallback={<SectionLoading what="the records check" />}>
        <RecordsSection provider={p} />
      </Suspense>
      <Suspense fallback={<SectionLoading what="signals" />}>
        <SignalsSection provider={p.address} labels={new Map(providers.value.providers.flatMap((x) => (x.label ? [[x.address, x.label] as const] : [])))} />
      </Suspense>
    </>
  );
}

/** A section still being read when the page is sent; without JavaScript it is not swapped in later. */
function SectionLoading({ what }: { what: string }) {
  return (
    <div className="section">
      <Loading what={what} />
      <noscript>
        <p className="muted small">Without JavaScript this section appears only once it has been read: reload the page in a moment.</p>
      </noscript>
    </div>
  );
}

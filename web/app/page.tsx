import { Suspense } from "react";
import { SearchForm } from "./search-form";
import { AuctionSection } from "./sections/auction";
import { ProvidersSection } from "./sections/providers";
import { RouteSection } from "./sections/orders";
import { ScoresSection } from "./sections/scores";
import { TitlesSection } from "./sections/titles";
import { TreeSection } from "./sections/tree";
import { Loading, Section } from "./ui";

const NAV = [
  ["search", "Search"],
  ["titles", "Titles"],
  ["auction", "Auction"],
  ["rejected", "Rejected bids"],
  ["scores", "Scorebook"],
  ["providers", "Providers"],
  ["route", "Orders"],
  ["tree", "Contracts"],
] as const;

/** A cold cache reads several contracts and log ranges; allow it time to finish. */
export const maxDuration = 30;

export default function Home() {
  return (
    <>
      <nav aria-label="Sections" className="nav">
        <ul>
          {NAV.map(([id, label]) => (
            <li key={id}>
              <a href={`#${id}`}>{label}</a>
            </li>
          ))}
        </ul>
      </nav>
      <Section
        id="search"
        title="Search is resolution"
        intro="Type a name such as best.swap-eth-usd, cheapest.swap-eth-usd or a misspelling. It is resolved through the ENS Universal Resolver with CCIP-Read on, exactly as an agent would."
      >
        <SearchForm />
      </Section>
      <Suspense fallback={<Loading what="titles" />}>
        <TitlesSection />
      </Suspense>
      <Suspense fallback={<Loading what="the auction" />}>
        <AuctionSection />
      </Suspense>
      <Suspense fallback={<Loading what="the scorebook" />}>
        <ScoresSection />
      </Suspense>
      <Suspense fallback={<Loading what="providers" />}>
        <ProvidersSection />
      </Suspense>
      <Suspense fallback={<Loading what="RouteHook orders" />}>
        <RouteSection />
      </Suspense>
      <Suspense fallback={<Loading what="the contract tree" />}>
        <TreeSection />
      </Suspense>
    </>
  );
}

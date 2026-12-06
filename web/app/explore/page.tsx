import { Suspense } from "react";
import { AuctionSection } from "../sections/auction";
import { ProvidersSection } from "../sections/providers";
import { RouteSection } from "../sections/orders";
import { ScoresSection } from "../sections/scores";
import { TitlesSection } from "../sections/titles";
import { TreeSection } from "../sections/tree";
import type { Metadata } from "next";
import { Loading } from "../ui";

export const metadata: Metadata = { title: "Ether8: explore" };

const NAV = [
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

export default function Explore() {
  return (
    <div className="page">
      <header className="page-head">
        <h1>Explore</h1>
        <p>Everything behind the answers, read live: titles, the sponsored auction, probe scores, providers, RouteHook orders and the contracts they come from.</p>
      </header>
      <nav aria-label="Sections" className="section-nav">
        <ul>
          {NAV.map(([id, label]) => (
            <li key={id}>
              <a href={`#${id}`}>{label}</a>
            </li>
          ))}
        </ul>
      </nav>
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
    </div>
  );
}

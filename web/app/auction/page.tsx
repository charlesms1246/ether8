import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Ether8: auction" };

export default function AuctionPage() {
  return (
    <div className="page page-narrow">
      <header className="page-head">
        <h1>Auction</h1>
        <p>
          Coming next: the sponsored Uniswap auction, one intent at a time. Until then its live state is on <Link href="/explore#auction">Explore</Link>.
        </p>
      </header>
    </div>
  );
}

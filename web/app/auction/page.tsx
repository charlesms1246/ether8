// The sponsored Uniswap auction for one intent, laid out as a trading terminal: the header strip,
// the clearing price chart, the demand ladder and bids, the bid panel, and tabs underneath. Every
// value is read from chain; with no open sale the page says so and shows the last one.
import { DICTIONARY } from "@ether8/names";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { formatUnits } from "viem";
import { CHAIN } from "@/lib/chain";
import { liveAuction, liveProviders, liveRoute, liveTerminal, liveTree } from "@/lib/live";
import { q96ToPrice } from "@/lib/price";
import type { Phase, Terminal } from "@/lib/terminal";
import { Tabs } from "../tabs";
import { Addr, Block, Loading, TableWrap, Unavailable, bps } from "../ui";
import { BidPanel, MyBids, type PanelProvider } from "./bid-panel";
import { BidList, Ladder } from "./book";
import { PriceChart } from "./chart";
import { IntentPicker } from "./intent-picker";

export const metadata: Metadata = { title: "Ether8: auction" };
export const maxDuration = 30;

const PHASE: Record<Phase, string> = {
  not_started: "Not started",
  running: "Running",
  ended: "Ended",
  claims_open: "Claims open",
  awarded: "Awarded",
  at_risk: "At risk",
  lost: "Lost",
  none: "No sale",
};
const SECONDS_PER_BLOCK = 12;
/** The qualifier of the title the market sells (the dictionary's sponsored one). */
const SPONSORED = Object.keys(DICTIONARY.qualifiers.sponsored)[0] ?? "featured";

export default function AuctionPage({ searchParams }: PageProps<"/auction">) {
  return (
    <div className="page page-terminal">
      <h1 className="sr-only">Sponsored auction</h1>
      <Suspense fallback={<Loading what="the auction" />}>
        <Body searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

function countdown(blocks: bigint) {
  const s = Number(blocks) * SECONDS_PER_BLOCK;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `≈ ${h ? `${h} h ` : ""}${m} min`;
}

async function Body({ searchParams }: Pick<PageProps<"/auction">, "searchParams">) {
  const tree = await liveTree();
  if (!tree.ok) return <Unavailable what="Auction" reason={tree.error} />;
  const intents = tree.value.intents.map((i) => i.intent).sort();
  const raw = (await searchParams).intent;
  const asked = Array.isArray(raw) ? raw[0] : raw;
  // Only an intent of the tree is read; anything else falls back to the first one.
  const intent = asked && intents.includes(asked) ? asked : intents[0];
  if (!intent) return <Unavailable what="Auction" reason="the tree has no intent" />;

  const [state, terminal, providers, route] = await Promise.all([liveAuction(), liveTerminal(intent), liveProviders(), liveRoute()]);
  if (!state.ok) return <Unavailable what="Auction" reason={state.error} />;
  if (!terminal.ok) return <Unavailable what="Auction" reason={terminal.error} />;
  const t = terminal.value;
  const a = state.value;
  // Every sponsored title the market can sell: the dictionary's sponsored qualifier on each intent
  // of the tree (the market's keys), and any intent the market's sales name.
  const titles = [...new Set([...intents, ...a.auctions.map((s) => s.intent)])]
    .sort()
    .map((i) => ({ value: i, label: `${SPONSORED}.${i}` }));
  const sale = t.sale;
  const currency = a.currency;
  const fmt = { unitDecimals: sale?.unitDecimals ?? 18, currencyDecimals: currency?.decimals ?? 6, symbol: currency?.symbol ?? "USDC" };
  const labels = new Map<string, string>();
  const panelProviders: PanelProvider[] | null = providers.ok
    ? providers.value.providers.map((p) => {
        if (p.label) labels.set(p.address, p.label);
        return { address: p.address, label: p.label, status: p.status, intents: p.intents, verified: p.accounts.filter((x) => x.verified).map((x) => x.account) };
      })
    : null;
  const price = (q: bigint | null) => (q === null ? "unavailable" : q96ToPrice(q, fmt.unitDecimals, fmt.currencyDecimals));

  return (
    <div className="terminal">
      <header className="term-head">
        <IntentPicker titles={titles} intent={intent} />
        {a.notLive ? (
          <p className="muted">{a.notLive}</p>
        ) : (
          <dl className="term-stats">
            <Stat label={`Clearing (${fmt.symbol}/unit)`} value={sale ? price(sale.clearingPrice) : "none"} />
            <Stat label="Raised" value={sale?.currencyRaised != null ? `${formatUnits(sale.currencyRaised, fmt.currencyDecimals)} ${fmt.symbol}` : "none"} />
            <Stat
              label="Units sold"
              value={sale && t.cleared !== null && sale.totalSupply !== null ? `${formatUnits(t.cleared, fmt.unitDecimals)} of ${formatUnits(sale.totalSupply, fmt.unitDecimals)}` : "unavailable"}
            />
            <Stat label="Sale epoch" value={sale ? sale.epoch.toString() : "none"} />
            <Stat label="Phase" value={PHASE[t.phase]} title={t.phaseSource} tone={t.phase} />
            <Stat label={ends(t).label} value={ends(t).value} />
          </dl>
        )}
      </header>

      {!sale ? (
        <p className="term-note">No sale has been opened for featured.{intent} yet, so there is nothing to bid in.</p>
      ) : !t.open ? (
        <p className="term-note">
          No sale for featured.{intent} is taking bids now. Shown: the last sale, epoch {sale.epoch.toString()}.
        </p>
      ) : null}

      <div className="term-grid">
        <section className="term-panel term-chart" aria-label="Price">
          <Tabs
            label="Price and routing"
            tabs={[
              {
                id: "chart",
                title: "Chart",
                panel:
                  sale && sale.startBlock !== null && sale.endBlock !== null && t.checkpoints ? (
                    <PriceChart
                      checkpoints={t.checkpoints}
                      startBlock={sale.startBlock}
                      endBlock={sale.endBlock}
                      head={t.head}
                      floorQ96={sale.floorPrice}
                      unitDecimals={fmt.unitDecimals}
                      currencyDecimals={fmt.currencyDecimals}
                      symbol={fmt.symbol}
                    />
                  ) : (
                    <p className="muted pad">{t.logsError ? `Checkpoints unavailable: ${t.logsError}` : "No sale to chart."}</p>
                  ),
              },
              { id: "routing", title: "Routing", panel: <Routing intent={intent} route={route} labels={labels} /> },
            ]}
          />
        </section>

        <section className="term-panel term-book" aria-label="Demand">
          <Tabs
            label="Demand"
            tabs={[
              { id: "ladder", title: "Ladder", panel: t.bids ? <Ladder bids={t.bids} clearingQ96={sale?.clearingPrice ?? null} fmt={fmt} /> : <p className="muted pad">{t.logsError ?? "No sale."}</p> },
              { id: "bids", title: "Bids", panel: t.bids ? <BidList bids={t.bids} labels={labels} fmt={fmt} /> : <p className="muted pad">{t.logsError ?? "No sale."}</p> },
            ]}
          />
        </section>

        <aside className="term-panel term-bid" aria-label="Bid">
          <BidPanel
            intent={intent}
            open={t.open}
            fmt={fmt}
            tickSpacing={t.tickSpacing}
            floorQ96={sale?.floorPrice ?? null}
            clearingQ96={sale?.clearingPrice ?? null}
            rules={t.rules}
            providers={panelProviders}
          />
          {t.rulesError ? <p className="hint">Rules unavailable: {t.rulesError}</p> : null}
        </aside>

        <section className="term-panel term-bottom" aria-label="Account and history">
          <Tabs
            label="Account and history"
            tabs={[
              { id: "mine", title: "My bids", panel: <MyBids intent={intent} saleEpoch={sale?.epoch.toString()} bids={t.bids} providers={panelProviders} fmt={fmt} /> },
              { id: "history", title: "Sale history", panel: <History t={t} price={price} fmt={fmt} /> },
              { id: "awards", title: "Awards", panel: <Awards t={t} intent={intent} /> },
              { id: "rules", title: "Rules", panel: <Rules t={t} fmt={fmt} /> },
            ]}
          />
        </section>
      </div>

      <p className="term-status">
        <span className="dot-live" aria-hidden="true" /> {CHAIN.name} · block <Block n={t.head} />
        {sale ? (
          <>
            {" "}
            · auction <Addr address={sale.address} />
          </>
        ) : null}{" "}
        · <Link href="/connect">bid as an agent</Link>
      </p>
    </div>
  );
}

function ends(t: Terminal): { label: string; value: string } {
  const s = t.sale;
  if (!s || s.endBlock === null || s.claimBlock === null) return { label: "Ends in", value: "none" };
  if (t.head < s.endBlock) return { label: "Ends in", value: `${countdown(s.endBlock - t.head)} (block ${s.endBlock})` };
  if (t.head < s.claimBlock) return { label: "Claims in", value: `${countdown(s.claimBlock - t.head)} (block ${s.claimBlock})` };
  return { label: "Ended", value: `block ${s.endBlock}` };
}

function Stat({ label, value, title, tone }: { label: string; value: string; title?: string; tone?: Phase }) {
  return (
    <div title={title}>
      <dt>{label}</dt>
      <dd className={tone ? `mono phase-${tone}` : "mono"}>{value}</dd>
    </div>
  );
}

function Routing({ intent, route, labels }: { intent: string; route: Awaited<ReturnType<typeof liveRoute>>; labels: Map<string, string> }) {
  if (!route.ok) return <Unavailable what="Routing" reason={route.error} />;
  const pool = route.value.pools.find((p) => p.intent === `featured.${intent}`);
  if (!pool) return <p className="muted pad">No sponsored pool for featured.{intent} exists yet.</p>;
  if ("error" in pool) return <Unavailable what="Routing" reason={pool.error} />;
  if (!pool.members.length) return <p className="muted pad">The sponsored pool has no member for epoch {pool.epoch.toString()}.</p>;
  const total = pool.members.reduce((s, m) => s + m.weight, 0n);
  return (
    <TableWrap label="Sponsored routing">
      <table className="dense">
        <caption className="muted small">
          featured.{intent}, epoch {pool.epoch.toString()}
          {pool.expired ? " (expired)" : ""}: the awarded weights and each member&rsquo;s live SWRR credit.
        </caption>
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col" className="num">
              Weight
            </th>
            <th scope="col" className="num">
              Share
            </th>
            <th scope="col" className="num">
              SWRR credit
            </th>
          </tr>
        </thead>
        <tbody>
          {pool.members.map((m) => (
            <tr key={m.address}>
              <td>
                <Addr address={m.address} label={labels.get(m.address)} />
              </td>
              <td className="num mono">{m.weight.toString()}</td>
              <td className="num mono">{total ? bps((m.weight * 10_000n) / total) : "none"}</td>
              <td className="num mono">{m.credit.toString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

function History({ t, price, fmt }: { t: Terminal; price: (q: bigint | null) => string; fmt: { currencyDecimals: number; symbol: string } }) {
  if (!t.history.length) return <p className="muted pad">No sale found for this intent.</p>;
  return (
    <table className="dense">
      <caption className="sr-only">Sales of this intent, newest first</caption>
      <thead>
        <tr>
          <th scope="col">Epoch</th>
          <th scope="col">Auction</th>
          <th scope="col" className="num">
            Clearing
          </th>
          <th scope="col" className="num">
            Raised
          </th>
          <th scope="col">Graduated</th>
          <th scope="col">Awarded</th>
        </tr>
      </thead>
      <tbody>
        {t.history.map((s) => (
          <tr key={s.address}>
            <td className="mono">{s.epoch.toString()}</td>
            <td>
              <Addr address={s.address} />
            </td>
            <td className="num mono">{price(s.clearingPrice)}</td>
            <td className="num mono">{s.currencyRaised !== null ? `${formatUnits(s.currencyRaised, fmt.currencyDecimals)} ${fmt.symbol}` : "unavailable"}</td>
            <td>{s.graduated === null ? "unavailable" : s.graduated ? "yes" : "no"}</td>
            <td>{s.lastAwarded ? "yes" : "no"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Awards({ t, intent }: { t: Terminal; intent: string }) {
  const awarded = t.history.find((s) => s.lastAwarded);
  return (
    <p className="pad">
      {awarded ? (
        <>
          <span className="name">featured.{intent}</span> was last awarded from the epoch {awarded.epoch.toString()} sale (<Addr address={awarded.address} />
          ). Its routing is under Routing, above.
        </>
      ) : (
        <>
          <span className="name">featured.{intent}</span> has not been awarded from any sale the site found.
        </>
      )}
    </p>
  );
}

function Rules({ t, fmt }: { t: Terminal; fmt: { currencyDecimals: number; symbol: string } }) {
  if (!t.rules) return <p className="muted pad">The eligibility rules could not be read{t.rulesError ? `: ${t.rulesError}` : "."}</p>;
  const r = t.rules;
  return (
    <ul className="rules pad">
      <li>Only a provider listed for this intent, live and past its probation of {r.probationEpochs.toString()} epochs, may bid.</li>
      <li>It must be eligible in the ranking at score epoch {r.scoreEpoch.toString()} (the score floor).</li>
      <li>The wallet that bids must be one of the provider&rsquo;s accounts, with a valid ENSIP-28 proof (consent).</li>
      <li>
        Each bid is at least {formatUnits(r.minBid, fmt.currencyDecimals)} {fmt.symbol}. A provider, with its cluster, commits at most {formatUnits(r.cap, fmt.currencyDecimals)} {fmt.symbol} in the sale, even
        if outbid.
      </li>
      <li>The max price is rounded down to the auction&rsquo;s tick and must be above the clearing price.</li>
    </ul>
  );
}

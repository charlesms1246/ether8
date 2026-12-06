// The provider console's four sections. Each reads its own data and shows an explicit
// "unavailable: reason" when it cannot, so one failed read never blanks the page.
import { MAX_ACCOUNTS } from "@ether8/ensip28";
import { type Address, formatUnits, isAddressEqual } from "viem";
import { type Check, MCP_KEY, type Liveness, rankOf, recordsChecks, sparkPath, sparkPoints, titleShares } from "@/lib/console";
import { CHAIN } from "@/lib/chain";
import { liveMarket, liveMcp, liveScores, liveSignals, liveTitles, liveWhy } from "@/lib/live";
import type { Provider } from "@/lib/providers";
import { Addr, Badge, Block, KV, Section, TableWrap, Tx, Unavailable, bps, time } from "../../ui";

const pct = (bpsValue: number) => `${(bpsValue / 100).toFixed(2)}%`;

export async function StandingSection({ provider }: { provider: Address }) {
  const [titles, scores] = await Promise.all([liveTitles(), liveScores()]);
  const why = scores.ok ? await liveWhy(provider, scores.value.lastClosed) : null;
  return (
    <Section
      id="standing"
      title="Standing"
      intro="The titles that route traffic to this provider, its share of each (the title's weights record), and the probe score behind it: the median of the probers' reveals, scored by the ScoreBook."
    >
      <h3>Titles held</h3>
      {!titles.ok ? (
        <Unavailable what="Titles" reason={titles.error} />
      ) : (
        (() => {
          const held = titleShares(
            titles.value.intents.flatMap((i) => i.titles),
            provider,
          );
          return held.length === 0 ? (
            <p role="status" className="muted">
              No title routes to this provider now (read at block {titles.value.block.toString()}).
            </p>
          ) : (
            <TableWrap label="Titles held">
              <table>
                <caption className="sr-only">Titles that route to this provider, with its share</caption>
                <thead>
                  <tr>
                    <th scope="col">Title</th>
                    <th scope="col">Kind</th>
                    <th scope="col" className="num">Share of traffic</th>
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {held.map((t) => (
                    <tr key={t.name}>
                      <th scope="row" className="mono">
                        {t.name}
                      </th>
                      <td>{t.family === "sponsored" ? <Badge tone="warn">Sponsored</Badge> : <Badge tone="good">Organic</Badge>}</td>
                      <td className="num mono">{bps(t.share)}</td>
                      <td className="small">
                        {t.verdict.usable ? <>live until {time(t.verdict.until)}</> : <span className="muted">not usable: {t.verdict.reason.replace(/_/g, " ")}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          );
        })()
      )}

      <h3>Probe score</h3>
      {!scores.ok ? (
        <Unavailable what="Scorebook" reason={scores.error} />
      ) : (
        (() => {
          const s = scores.value;
          const row = s.rows.find((r) => isAddressEqual(r.provider, provider));
          const rank = rankOf(
            s.rows.map((r) => ({ provider: r.provider, score: r.onChain })),
            provider,
          );
          const history = [...s.epochs].reverse().map((e) => ({ epoch: e, score: row?.scores[e.toString()]?.score ?? null }));
          return (
            <>
              <KV
                items={[
                  [
                    `Score, epoch ${s.lastClosed}`,
                    row?.onChain == null ? (
                      <span className="muted">none recorded</span>
                    ) : (
                      <span>
                        <span className="mono">{row.onChain} / 10000</span>{" "}
                        {row.onChain >= s.floor ? <Badge tone="good">at or above floor</Badge> : <Badge tone="bad">below floor</Badge>}
                      </span>
                    ),
                  ],
                  ["Rank", rank ? <span className="mono">{`${rank.rank} of ${rank.of} scored`}</span> : <span className="muted">unranked: no score</span>],
                  ["Floor", <span key="f" className="mono">{s.floor} / 10000</span>],
                  [`Last ${history.length} epochs`, <Sparkline key="s" history={history} floor={s.floor} />],
                ]}
              />
              <h3>Why</h3>
              {!why ? null : !why.ok ? (
                <Unavailable what="Probe reports" reason={why.error} />
              ) : !why.value.median ? (
                <p role="status" className="muted">
                  No reveal for epoch {s.lastClosed.toString()} in blocks {why.value.scan.from.toString()}–{why.value.scan.to.toString()}.
                </p>
              ) : (
                <>
                  <KV
                    items={[
                      ["Latency p50 (median)", <span key="l" className="mono">{why.value.median.latencyP50} ms</span>],
                      ["Availability (median)", <span key="a" className="mono">{pct(why.value.median.availabilityBps)}</span>],
                      [
                        "Schema OK",
                        <span key="s">
                          {why.value.median.schemaOk ? <Badge tone="good">yes</Badge> : <Badge tone="bad">no</Badge>}{" "}
                          <span className="muted small">
                            {why.value.reveals.filter((r) => r.schemaOk).length} of {why.value.reveals.length} probers
                          </span>
                        </span>,
                      ],
                      [
                        "Score from these",
                        <span key="c" className="mono">
                          {why.value.median.score}
                          {row?.onChain != null && row.onChain !== why.value.median.score ? (
                            <span className="muted small"> (stored {row.onChain}: outliers or late reveals differ)</span>
                          ) : null}
                        </span>,
                      ],
                    ]}
                  />
                  <p className="muted small">
                    score = availability × {why.value.latencyRef} / ({why.value.latencyRef} + latency), 0 when the schema fails; from {why.value.reveals.length} Revealed events of
                    epoch {why.value.epoch.toString()} (via {why.value.scan.source}).
                  </p>
                </>
              )}
            </>
          );
        })()
      )}
    </Section>
  );
}

/** Scores of the shown epochs, oldest first, as a small SVG line with the floor marked. */
function Sparkline({ history, floor }: { history: { epoch: bigint; score: number | null }[]; floor: number }) {
  const W = 160;
  const H = 32;
  const known = history.filter((h) => h.score !== null);
  if (known.length === 0) return <span className="muted">no score in these epochs</span>;
  const floorY = 2 + (H - 4) * (1 - floor / 10_000);
  const summary = history.map((h) => `epoch ${h.epoch}: ${h.score ?? "none"}`).join(", ");
  return (
    <span className="spark">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Scores, oldest first: ${summary}`}>
        <line className="spark-floor" x1="0" x2={W} y1={floorY} y2={floorY} />
        <path className="spark-line" d={sparkPath(history.map((h) => h.score), W, H)} />
        {sparkPoints(history.map((h) => h.score), W, H).map((p, i) => (p ? <circle key={i} className="spark-dot" cx={p.x} cy={p.y} r="1.75" /> : null))}
      </svg>
      <span className="muted small mono" aria-hidden="true">
        {known[known.length - 1].score}
      </span>
    </span>
  );
}

export async function MarketSection({ provider }: { provider: Address }) {
  const market = await liveMarket(provider);
  return (
    <Section
      id="market"
      title="Market"
      intro="The provider's bond in each RouteHook pool (organic and featured), the rule versions it opted in to, whether the routing snapshot froze it, and how its orders settled."
    >
      {!market.ok ? (
        <Unavailable what="RouteHook" reason={market.error} />
      ) : (
        (() => {
          const m = market.value;
          const usd = (v: bigint) => `${formatUnits(v, m.currency.decimals)} ${m.currency.symbol}`;
          const o = m.outcomes;
          return (
            <>
              <TableWrap label="Pools">
                <table>
                  <caption className="sr-only">Bond and opt-ins per pool</caption>
                  <thead>
                    <tr>
                      <th scope="col">Pool</th>
                      <th scope="col" className="num">Bond</th>
                      <th scope="col" className="num">Reserved</th>
                      <th scope="col" className="num">Open orders</th>
                      <th scope="col">Opted in</th>
                      <th scope="col">Routing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m.pools.map((p) => (
                      <tr key={p.name}>
                        <th scope="row">
                          <span className="mono">{p.name}</span>{" "}
                          {p.family === "sponsored" ? <Badge tone="warn">Sponsored</Badge> : <Badge tone="good">Organic</Badge>}
                          {p.created === null ? <div className="muted small">no PoolCreated event found; name tried</div> : null}
                        </th>
                        {"error" in p.bond ? (
                          <td colSpan={3} className="muted">
                            unavailable: {p.bond.error}
                          </td>
                        ) : (
                          <>
                            <td className="num mono">
                              {usd(p.bond.amount)}
                              {p.bond.out ? <div className="small">out{p.bond.unbondsAt ? `, unbonds ${time(p.bond.unbondsAt)}` : ""}</div> : null}
                            </td>
                            <td className="num mono">{usd(p.bond.reserved)}</td>
                            <td className="num mono">{p.bond.open}</td>
                          </>
                        )}
                        <td className="small">
                          {p.versions.length === 0
                            ? <span className="muted">no rule set</span>
                            : p.versions.map((v, i) => (
                                <span key={v.version}>
                                  {i ? ", " : null}v{v.version}{" "}
                                  {v.optedIn === null ? <span className="muted">unreadable</span> : v.optedIn ? "yes" : <span className="muted">no</span>}
                                </span>
                              ))}
                        </td>
                        <td className="small">
                          {"error" in p.snapshot ? (
                            <span className="muted">unavailable: {p.snapshot.error}</span>
                          ) : p.snapshot.epoch === 0n ? (
                            <span className="muted">not synced yet</span>
                          ) : !p.snapshot.member ? (
                            <span className="muted">not a member (epoch {p.snapshot.epoch.toString()})</span>
                          ) : p.snapshot.frozen ? (
                            <Badge tone="bad">frozen</Badge>
                          ) : (
                            <Badge tone="good">routed</Badge>
                          )}
                          {p.lastFrozenBlock !== null ? (
                            <div className="muted">
                              last frozen <Block n={p.lastFrozenBlock} />
                            </div>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
              <h3>Settled outcomes</h3>
              <KV
                items={[
                  ["Routed", <span key="r" className="mono">{o.routed}</span>],
                  ["Released", <span key="rl" className="mono">{o.released} · {usd(o.releasedAmount)}</span>],
                  ["Refunded", <span key="rf" className="mono">{o.refunded} · {usd(o.refundedAmount)}</span>],
                  ["Burned", <span key="b" className="mono">{o.burned} · {usd(o.burnedAmount)}</span>],
                  ["Disputed", <span key="d" className="mono">{o.disputed}</span>],
                  ["Not settled yet", <span key="o" className="mono">{o.open}</span>],
                ]}
              />
              <p className="muted small">
                From the hook <Addr address={m.hook} />&rsquo;s events in blocks {m.scan.from.toString()}–{m.scan.to.toString()} (via {m.scan.source}); bond and opt-ins from{" "}
                <span className="mono">bondOf</span> and <span className="mono">optedIn</span>.
              </p>
            </>
          );
        })()
      )}
    </Section>
  );
}

const MARK: Record<Check["state"], string> = { pass: "✓", fail: "✕", unavailable: "·" };
const SAID: Record<Check["state"], string> = { pass: "pass", fail: "fail", unavailable: "unavailable" };

export async function RecordsSection({ provider }: { provider: Provider }) {
  const endpoint = provider.records?.endpoints.find((e) => e.key === MCP_KEY)?.value ?? null;
  const [probe, market] = await Promise.all([
    endpoint && URL.canParse(endpoint) && new URL(endpoint).protocol === "https:" ? liveMcp(endpoint) : Promise.resolve(null),
    liveMarket(provider.address),
  ]);
  const mcp: Liveness = !probe
    ? { state: "unavailable", reason: "not probed" }
    : !probe.ok
      ? { state: "unavailable", reason: probe.error }
      : probe.value
        ? { state: "pass", reason: "answered a JSON-RPC tools/list (or asked to be paid)" }
        : { state: "fail", reason: "no valid tools/list answer: https only, public addresses only, no redirects, 10 s" };
  const checks = recordsChecks(provider, {
    chainId: CHAIN.id,
    maxAccounts: MAX_ACCOUNTS,
    usdc: market.ok ? market.value.currency.address : null,
    mcp,
  });
  const failed = checks.filter((c) => c.state === "fail").length;
  return (
    <Section
      id="records"
      title="Records check"
      intro={
        <>
          A rich results test for the agent records of <span className="mono">{provider.name}</span>: what an agent reads before it calls or pays this provider.
        </>
      }
    >
      <p role="status" className={failed ? "notice" : "muted"}>
        {checks.filter((c) => c.state === "pass").length} of {checks.length} checks pass
        {failed ? `, ${failed} fail` : ""}
        {checks.some((c) => c.state === "unavailable") ? `, ${checks.filter((c) => c.state === "unavailable").length} unavailable` : ""}.
      </p>
      <ul className="checks records-checks">
        {checks.map((c) => (
          <li key={c.id} className={c.state === "pass" ? "check-ok" : c.state === "fail" ? "check-bad" : "check-unknown"}>
            <span className="check-mark" aria-hidden="true">
              {MARK[c.state]}
            </span>
            <span>
              <span className="muted small">{c.standard}</span> {c.label}
              <span className="sr-only">: {SAID[c.state]}</span>
              <span className="check-why break">{c.reason}</span>
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

const KIND: Record<string, string> = {
  shared_payee: "Shared payee",
  shared_account: "Shared account",
  funding_link: "Funding link",
  listing_burst: "Listing burst",
  cluster: "Cluster",
};

export async function SignalsSection({ provider, labels }: { provider: Address; labels: Map<Address, string> }) {
  const signals = await liveSignals();
  const report = signals.ok ? signals.value.reports.find((r) => isAddressEqual(r.provider, provider)) : null;
  return (
    <Section
      id="signals"
      title="Signals"
      intro="What public chain data links this provider to others: a shared payee or account, a common funder shortly before listing, a burst of listings, the provider book's cluster."
    >
      <p className="notice">
        <strong>Signals are shown to people and never change a score, rank or routing.</strong> {report?.note.replace(/`/g, "") ?? null}
      </p>
      {!signals.ok ? (
        <Unavailable what="Signals" reason={signals.error} />
      ) : (
        <>
          {!report ? (
            <p role="status" className="muted">
              This provider is not among the listings the signals read (a delisted provider has none).
            </p>
          ) : report.signals.length === 0 ? (
            <p role="status" className="muted">
              No signal: nothing on chain links this provider to another.
            </p>
          ) : (
            <ul className="plain signal-list">
              {report.signals.map((s, i) => (
                <li key={`${s.kind}-${i}`}>
                  <Badge tone="neutral">{KIND[s.kind] ?? s.kind}</Badge> {s.reason}
                  {s.with.length ? (
                    <div className="small">
                      With:{" "}
                      {s.with.map((w, j) => (
                        <span key={w}>
                          {j ? ", " : null}
                          <Addr address={w} label={labels.get(w)} />
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {s.evidence.txs.length ? (
                    <div className="small">
                      Evidence:{" "}
                      {s.evidence.txs.map((tx, j) => (
                        <span key={tx}>
                          {j ? ", " : null}
                          <Tx hash={tx} />
                        </span>
                      ))}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <p className="muted small">
            Computed by the signals service at {signals.value.source}
            {signals.value.computedAt ? `, ${signals.value.computedAt}` : " (no computedAt given)"}, from the provider book&rsquo;s events, the ENSIP-28 lists and the transfers shortly before each
            listing (@ether8/signals).
          </p>
        </>
      )}
    </Section>
  );
}

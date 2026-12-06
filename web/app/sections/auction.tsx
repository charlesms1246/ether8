import { liveAuction } from "@/lib/live";
import { Addr, Badge, Block, KV, NameLink, Section, Tx, Unavailable, TableWrap } from "../ui";

export async function AuctionSection() {
  const result = await liveAuction();
  return (
    <>
      <Section
        id="auction"
        title="Sponsored auction"
        intro="Sponsored routing units for featured. are sold in a quality-gated Uniswap continuous clearing auction. The market is found through TitleAwarder.sponsor(), and each auction through the market's sales of an intent and epoch."
      >
        {!result.ok ? (
          <Unavailable what="Auction state" reason={result.error} />
        ) : (
          <>
            {result.value.notLive ? (
              <p role="status" className="notice">
                <Badge tone="warn">not live yet</Badge> {result.value.notLive.replace(/^not live yet: /, "")}
              </p>
            ) : (
              <KV items={[["Market", <Addr key="m" address={result.value.market} />], ["Current epoch", result.value.currentEpoch.toString()]]} />
            )}
            <h3>featured. names</h3>
            <ul>
              {result.value.featured.map((f) => (
                <li key={f.name}>
                  <NameLink name={f.name} /> {f.reserved ? <Badge tone="good">reserved</Badge> : <Badge tone="neutral">not reserved</Badge>}
                </li>
              ))}
            </ul>
            {result.value.auctions.length > 0 ? (
              <TableWrap label="Auctions for the current and next epoch">
                <table>
                  <caption>Auctions for the current and next epoch</caption>
                  <thead>
                    <tr>
                      <th scope="col">Intent, epoch</th>
                      <th scope="col">Auction</th>
                      <th scope="col">Blocks</th>
                      <th scope="col">Clearing / floor (Q96)</th>
                      <th scope="col">Raised</th>
                      <th scope="col">Graduated</th>
                      <th scope="col">Bids</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.value.auctions.map((a) => (
                      <tr key={a.address}>
                        <th scope="row">
                          <span className="mono">{a.intent}</span> <span className="muted">epoch {a.epoch.toString()}</span>
                        </th>
                        <td>
                          <Addr address={a.address} />
                          <div className="muted small">
                            units <Addr address={a.units} />
                          </div>
                        </td>
                        <td className="mono small">
                          start {a.startBlock?.toString() ?? "?"} · end {a.endBlock?.toString() ?? "?"} · claim {a.claimBlock?.toString() ?? "?"}
                        </td>
                        <td className="mono small">
                          {a.clearingPrice?.toString() ?? "?"} / {a.floorPrice?.toString() ?? "?"}
                        </td>
                        <td className="mono">{a.currencyRaised?.toString() ?? "?"}</td>
                        <td>{a.graduated === null ? "?" : a.graduated ? <Badge tone="good">yes</Badge> : <Badge tone="neutral">no</Badge>}</td>
                        <td>
                          {a.bids.length === 0 ? (
                            <span className="muted">none</span>
                          ) : (
                            <ul className="plain">
                              {a.bids.map((b) => (
                                <li key={b.id.toString()}>
                                  #{b.id.toString()} <Addr address={b.owner} /> {b.amount.toString()} <Tx hash={b.tx} />
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            ) : null}
          </>
        )}
      </Section>
      <Section
        id="rejected"
        title="Rejected bids"
        intro="A bid the EligibilityHook refuses reverts, so it leaves no event. Failed transactions to each auction are replayed at their parent block and the revert is decoded: not a live provider, in probation, below the score floor, account not listed, no ENSIP-28 consent, bid too small, provider or cluster cap exceeded."
      >
        {!result.ok ? (
          <Unavailable what="Rejected bids" reason={result.error} />
        ) : result.value.rejected === null ? (
          <p role="status" className="notice">
            <Badge tone="neutral">none to show</Badge> {result.value.rejectedNote}
          </p>
        ) : result.value.rejected.length === 0 ? (
          <p role="status">No failed bid transactions to the open auctions.</p>
        ) : (
          <TableWrap label="Rejected bids">
            <table>
              <caption>Failed bids, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Transaction</th>
                  <th scope="col">Bidder</th>
                  <th scope="col">Block</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {result.value.rejected.map((r) => (
                  <tr key={r.tx}>
                    <th scope="row">
                      <Tx hash={r.tx} />
                    </th>
                    <td>
                      <Addr address={r.from} />
                    </td>
                    <td>
                      <Block n={r.block} />
                    </td>
                    <td className="mono">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </Section>
    </>
  );
}

import { liveAuction } from "@/lib/live";
import { Addr, Amount, Badge, Block, KV, NameLink, Q96, Section, Tx, Unavailable, TableWrap } from "../ui";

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
              <KV
                items={[
                  ["Market", <Addr key="m" address={result.value.market} />],
                  ["Current epoch", result.value.currentEpoch.toString()],
                  ["Sales from", result.value.salesSource ?? "direct reads"],
                ]}
              />
            )}
            <h3>featured. names</h3>
            <ul>
              {result.value.featured.map((f) => (
                <li key={f.name}>
                  <NameLink name={f.name} />{" "}
                  {f.reserved === null ? (
                    <Badge tone="neutral">reservation unavailable: {f.reservedError}</Badge>
                  ) : f.reserved ? (
                    <Badge tone="good">reserved</Badge>
                  ) : (
                    <Badge tone="neutral">not reserved</Badge>
                  )}
                </li>
              ))}
            </ul>
            {result.value.notLive ? null : result.value.auctions.length === 0 ? (
              <p role="status">No sale has been opened ({result.value.salesSource ?? "direct reads"}), and none exists for the current, next or last awarded epoch.</p>
            ) : (
              <TableWrap label="Latest sales">
                <table>
                  <caption>Latest {result.value.auctions.length} sales, newest epoch first</caption>
                  <thead>
                    <tr>
                      <th scope="col">Intent, epoch</th>
                      <th scope="col">Auction</th>
                      <th scope="col">Blocks</th>
                      <th scope="col">Clearing / floor price</th>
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
                          {a.lastAwarded ? (
                            <div>
                              <Badge tone="good">last awarded</Badge>
                            </div>
                          ) : a.epoch < result.value.currentEpoch ? (
                            <div>
                              <Badge tone="neutral">past</Badge>
                            </div>
                          ) : null}
                        </th>
                        <td>
                          <Addr address={a.address} />
                          <div className="muted small">
                            units <Addr address={a.units} />
                          </div>
                        </td>
                        <td className="mono small">
                          start {a.startBlock?.toString() ?? "unavailable"} · end {a.endBlock?.toString() ?? "unavailable"} · claim{" "}
                          {a.claimBlock?.toString() ?? "unavailable"}
                        </td>
                        <td className="mono small">
                          <Q96 value={a.clearingPrice} unitDecimals={a.unitDecimals} currency={result.value.currency} /> /{" "}
                          <Q96 value={a.floorPrice} unitDecimals={a.unitDecimals} currency={result.value.currency} />
                        </td>
                        <td className="mono">
                          {result.value.currency ? (
                            <Amount value={a.currencyRaised} decimals={result.value.currency.decimals} unit={result.value.currency.symbol} raw="base units" />
                          ) : (
                            <span className="muted">unavailable</span>
                          )}
                        </td>
                        <td>{a.graduated === null ? <span className="muted">unavailable</span> : a.graduated ? <Badge tone="good">yes</Badge> : <Badge tone="neutral">no</Badge>}</td>
                        <td>
                          {a.bids === null ? (
                            <span className="muted">unavailable: {a.bidsError}</span>
                          ) : a.bids.length === 0 ? (
                            <span className="muted">no BidSubmitted event</span>
                          ) : (
                            <ul className="plain">
                              {a.bids.map((b) => (
                                <li key={b.id.toString()}>
                                  #{b.id.toString()} <Addr address={b.owner} />{" "}
                                  {result.value.currency ? (
                                    <Amount value={b.amount} decimals={result.value.currency.decimals} unit={result.value.currency.symbol} raw="base units" />
                                  ) : (
                                    b.amount.toString()
                                  )}{" "}
                                  <Tx hash={b.tx} />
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
            )}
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
        ) : result.value.rejectedError ? (
          <Unavailable what="Rejected bids" reason={result.value.rejectedError} />
        ) : result.value.rejected === null ? (
          <p role="status" className="notice">
            <Badge tone="neutral">none</Badge> {result.value.rejectedNote}
          </p>
        ) : result.value.rejected.length === 0 ? (
          <p role="status">The transaction index lists no failed transaction to the sales shown above.</p>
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

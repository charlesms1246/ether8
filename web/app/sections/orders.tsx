import { liveRoute } from "@/lib/live";
import { Addr, Badge, Block, KV, Section, type Tone, Tx, Unavailable, bps, time, units, TableWrap } from "../ui";
import { providerLabels } from "./labels";

const TONE: Record<string, Tone> = {
  open: "warn",
  delivered: "warn",
  disputed: "bad",
  released: "good",
  refunded: "neutral",
  burned: "bad",
};

export async function RouteSection() {
  const [result, labels] = await Promise.all([liveRoute(), providerLabels()]);
  return (
    <Section
      id="route"
      title="RouteHook orders and settlement"
      intro="The Uniswap v4 hook turns a purchase into a swap: it picks the provider by smooth weighted round robin over the title's weights, holds the payment in escrow and settles on delivery. Orders are read from Opened, Routed, Delivered, Released, Disputed, Refunded and Burned events; each state is the hook's own orderState."
    >
      {!result.ok ? (
        <Unavailable what="RouteHook" reason={result.error} />
      ) : (
        <>
          <KV
            items={[
              ["Hook", <Addr key="h" address={result.value.hook} />],
              ["PoolManager", <Addr key="pm" address={result.value.poolManager} />],
              ["Currency", <span key="c"><Addr address={result.value.currency.address} label={result.value.currency.symbol} /></span>],
              ["Pools", String(result.value.poolCount)],
              [
                "Fees accrued / burned",
                `${units(result.value.fees, result.value.currency.decimals)} / ${units(result.value.burned, result.value.currency.decimals)} ${result.value.currency.symbol}`,
              ],
            ]}
          />
          {result.value.pools.map((pool) =>
            "error" in pool ? (
              <Unavailable key={pool.intent} what={`Pool ${pool.intent}`} reason={pool.error} />
            ) : pool.epoch === 0n ? (
              <p key={pool.intent} role="status" className="notice">
                <span className="mono">{pool.intent}</span>: the pool exists but has not been synced to a published ranking yet (routing epoch 0, no members).
              </p>
            ) : pool.expired ? (
              <p key={pool.intent} role="status" className="notice">
                <span className="mono">{pool.intent}</span>: <Badge tone="warn">expired snapshot (no routing)</Badge> the last snapshot is of epoch{" "}
                {pool.epoch.toString()} and expired at {time(pool.expiresAt)}; the current epoch is {result.value.currentEpoch.toString()}. The pool
                routes again once a new sale is awarded and synced.
              </p>
            ) : (
              <TableWrap key={pool.intent} label={`Routing snapshot of pool ${pool.intent}`}>
                <table>
                  <caption>
                    Routing snapshot of pool <span className="mono">{pool.intent}</span>{" "}
                    <span className="muted">
                      (epoch {pool.epoch.toString()}
                      {pool.epoch < result.value.currentEpoch ? `, behind the current epoch ${result.value.currentEpoch}` : ""}
                      {pool.expiresAt !== null ? `, routes until ${time(pool.expiresAt)}` : ""}, rule v{pool.version}, price {units(pool.price, result.value.currency.decimals)} + fee{" "}
                      {units(pool.fee, result.value.currency.decimals)} {result.value.currency.symbol})
                    </span>
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Member</th>
                      <th scope="col" className="num">Weight</th>
                      <th scope="col" className="num">Credit</th>
                      <th scope="col">Active</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pool.members.map((m, i) => (
                      <tr key={m.address}>
                        <th scope="row">
                          <Addr address={m.address} label={labels.get(m.address)} />
                        </th>
                        <td className="num mono">{bps(m.weight)}</td>
                        <td className="num mono">{m.credit.toString()}</td>
                        <td>{(pool.inactive >> i) & 1 ? <Badge tone="bad">frozen</Badge> : <Badge tone="good">yes</Badge>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            ),
          )}
          <TableWrap label="RouteHook orders">
            <table>
              <caption>
                Latest {result.value.orders.length} of {result.value.totalOrders} orders{" "}
                <span className="muted">
                  (blocks {result.value.scan.from.toString()}–{result.value.scan.to.toString()}, via {result.value.scan.source})
                </span>
              </caption>
              <thead>
                <tr>
                  <th scope="col">Order</th>
                  <th scope="col">Pool</th>
                  <th scope="col">Buyer → provider</th>
                  <th scope="col" className="num">Price</th>
                  <th scope="col">State</th>
                  <th scope="col">Events</th>
                </tr>
              </thead>
              <tbody>
                {result.value.orders.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="muted">
                      No order in this range.
                    </td>
                  </tr>
                ) : (
                  result.value.orders.map((o) => (
                    <tr key={o.id}>
                      <th scope="row" className="mono" title={o.id}>
                        {o.id.slice(0, 10)}…
                      </th>
                      <td>
                        {o.poolName ? (
                          <Badge tone={o.poolName.startsWith("featured.") ? "warn" : "neutral"}>
                            {o.poolName.startsWith("featured.") ? "sponsored" : "organic"}
                          </Badge>
                        ) : null}
                        <div className="mono small">{o.poolName ?? (o.pool === null ? "unavailable" : `pool #${o.pool}`)}</div>
                      </td>
                      <td>
                        <Addr address={o.buyer} /> → <Addr address={o.provider} label={o.provider ? labels.get(o.provider) : null} />
                        {o.due ? <div className="muted small">due {time(o.due)}</div> : null}
                      </td>
                      <td className="num mono">{o.price === null ? "unavailable" : units(o.price, result.value.currency.decimals)}</td>
                      <td>
                        <Badge tone={TONE[o.status] ?? "neutral"}>{o.status}</Badge>
                        {o.statusTime ? <div className="muted small">{time(o.statusTime)}</div> : null}
                      </td>
                      <td>
                        <ol className="plain small">
                          {o.events.map((e) => (
                            <li key={`${e.tx}-${e.name}`}>
                              {e.name} <Block n={e.block} /> <Tx hash={e.tx} />
                            </li>
                          ))}
                        </ol>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </TableWrap>
        </>
      )}
    </Section>
  );
}

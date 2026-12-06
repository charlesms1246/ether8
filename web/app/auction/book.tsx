// The auction's demand: bids grouped by max-price tick, cumulative from the top, with the clearing
// price marked between the ticks still in and those priced out; and the bids one by one.
import { formatUnits } from "viem";
import { q96ToPrice } from "@/lib/price";
import type { TerminalBid } from "@/lib/terminal";
import { EXPLORER } from "@/lib/chain";
import { TableWrap, Tx } from "../ui";

type Fmt = { unitDecimals: number; currencyDecimals: number; symbol: string };

export function Ladder({ bids, clearingQ96, fmt }: { bids: TerminalBid[]; clearingQ96: bigint | null; fmt: Fmt }) {
  // Demand as submitted: a bid exits only once priced out or after the end, so exits do not move it.
  const byTick = new Map<bigint, bigint>();
  for (const b of bids) byTick.set(b.maxPriceQ96, (byTick.get(b.maxPriceQ96) ?? 0n) + b.amount);
  const rows = [...byTick.entries()].sort((a, b) => (a[0] === b[0] ? 0 : a[0] > b[0] ? -1 : 1));
  if (!rows.length) return <p className="muted pad">No bid yet: no demand above the floor.</p>;
  const cumulative: { tick: bigint; amount: bigint; total: bigint }[] = [];
  for (const [tick, amount] of rows) cumulative.push({ tick, amount, total: (cumulative.at(-1)?.total ?? 0n) + amount });
  const max = Number(cumulative.at(-1)!.total) || 1;
  const price = (q: bigint) => q96ToPrice(q, fmt.unitDecimals, fmt.currencyDecimals);
  // The clearing marker sits above the first tick at or below it: those bids are priced out.
  const split = clearingQ96 === null ? -1 : cumulative.findIndex((r) => r.tick <= clearingQ96);
  const at = split === -1 ? cumulative.length : split;
  const marker =
    clearingQ96 !== null ? (
      <tr className="ladder-clearing" key="clearing">
        <th scope="row" colSpan={3}>
          Clearing <span className="mono">{price(clearingQ96)}</span>
        </th>
      </tr>
    ) : null;
  const body = cumulative.map((r, i) => (
    // The depth bar grows from the right, as in an order book, drawn as the row's background.
    <tr key={r.tick.toString()} className={i >= at ? "ladder-out" : "ladder-in"} style={{ ["--depth" as string]: `${(Number(r.total) / max) * 100}%` }}>
      <td className="mono">{price(r.tick)}</td>
      <td className="num mono">{formatUnits(r.amount, fmt.currencyDecimals)}</td>
      <td className="num mono">{formatUnits(r.total, fmt.currencyDecimals)}</td>
    </tr>
  ));
  if (marker) body.splice(at, 0, marker);
  return (
    <table className="ladder">
      <caption className="sr-only">Demand by max price, highest first, with the clearing price marked</caption>
      <thead>
        <tr>
          <th scope="col">Price</th>
          <th scope="col" className="num">
            Size ({fmt.symbol})
          </th>
          <th scope="col" className="num">
            Total
          </th>
        </tr>
      </thead>
      <tbody>{body}</tbody>
    </table>
  );
}

const STATUS = { open: "open", exited: "exited", claimed: "claimed" } as const;

export function BidList({ bids, labels, fmt }: { bids: TerminalBid[]; labels: Map<string, string>; fmt: Fmt }) {
  if (!bids.length) return <p className="muted pad">No bid yet.</p>;
  return (
    <TableWrap label="Bids">
      <table className="dense">
        <caption className="sr-only">Every bid in this sale, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Bidder</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col" className="num">
              Max price
            </th>
            <th scope="col">Status</th>
            <th scope="col">Tx</th>
          </tr>
        </thead>
        <tbody>
          {[...bids].reverse().map((b) => (
            <tr key={b.id.toString()}>
              <td>
                {/* The provider's label alone keeps the narrow column on one line; the address is its title. */}
                <a className="mono" href={`${EXPLORER}/address/${b.owner}`} title={b.owner} rel="noreferrer" target="_blank">
                  {labels.get(b.owner) ?? `${b.owner.slice(0, 6)}…${b.owner.slice(-4)}`}
                  <span className="sr-only"> (opens the block explorer)</span>
                </a>
              </td>
              <td className="num mono">{formatUnits(b.amount, fmt.currencyDecimals)}</td>
              <td className="num mono">{q96ToPrice(b.maxPriceQ96, fmt.unitDecimals, fmt.currencyDecimals)}</td>
              <td>{STATUS[b.status]}</td>
              <td>
                <Tx hash={b.tx} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

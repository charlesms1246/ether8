"use client";

// The bid panel and the visitor's own bids. Readable signed out; bidding needs a wallet on Sepolia.
// The checks shown are the ones this page can make from what it read on chain; the hook's full
// check and the calldata come from the connector (lib/connector.ts), and the wallet signs.
import { useState } from "react";
import { type Address, formatUnits, isAddressEqual, parseUnits } from "viem";
import { type Check, ConnectorMissing, type Step, checkEligibility, prepareBid, prepareExitAndClaim } from "@/lib/connector";
import { priceToQ96, q96ToPrice, snapToTick } from "@/lib/price";
import type { TerminalBid } from "@/lib/terminal";
import { useWallet } from "../wallet";

export type PanelProvider = { address: Address; label: string | null; status: string; intents: string[]; verified: Address[] };
type Fmt = { unitDecimals: number; currencyDecimals: number; symbol: string };
type Rules = { scoreEpoch: bigint; probationEpochs: bigint; cap: bigint; minBid: bigint };

const failure = (error: unknown) =>
  error instanceof ConnectorMissing
    ? "The connector is not mounted in this site yet, so nothing can be prepared here. Agents can bid through the connector's prepare_bid."
    : ((error as { shortMessage?: string; message?: string })?.shortMessage ?? (error as Error)?.message ?? "failed").split("\n")[0];

/** The provider a wallet bids for: the provider itself, or one that lists it as a verified account. */
function providerOf(account: Address | null, providers: PanelProvider[] | null) {
  if (!account || !providers) return null;
  return providers.find((p) => isAddressEqual(p.address, account) || p.verified.some((a) => isAddressEqual(a, account))) ?? null;
}

export function BidPanel({
  intent,
  open,
  fmt,
  tickSpacing,
  floorQ96,
  clearingQ96,
  rules,
  providers,
}: {
  intent: string;
  open: boolean;
  fmt: Fmt;
  tickSpacing: bigint | null;
  floorQ96: bigint | null;
  clearingQ96: bigint | null;
  rules: Rules | null;
  providers: PanelProvider[] | null;
}) {
  const { account, onSepolia, client, switchToSepolia } = useWallet();
  const [amount, setAmount] = useState(rules ? formatUnits(rules.minBid, fmt.currencyDecimals) : "");
  const [maxPrice, setMaxPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "bad" | "good"; text: string } | null>(null);
  const [full, setFull] = useState<Check[] | string | null>(null);

  let amountUnits: bigint | null = null;
  try {
    amountUnits = amount.trim() ? parseUnits(amount.trim(), fmt.currencyDecimals) : null;
  } catch {
    amountUnits = null;
  }
  const wanted = maxPrice.trim() ? priceToQ96(maxPrice, fmt.unitDecimals, fmt.currencyDecimals) : null;
  const snapped = wanted !== null && tickSpacing !== null ? snapToTick(wanted, tickSpacing) : null;
  const provider = providerOf(account, providers);

  // What this page can check from its own reads; `null` is "not known here".
  const checks: { label: string; ok: boolean | null; why: string }[] = [
    { label: "Signed in on Sepolia", ok: !!account && onSepolia, why: !account ? "sign in with a browser wallet" : onSepolia ? "" : "switch the wallet to Sepolia" },
    { label: "Sale taking bids", ok: open, why: open ? "" : "no auction for this intent is open now" },
    {
      label: `A listed provider of ${intent}`,
      ok: account ? !!provider && provider.status === "claimed" && provider.intents.includes(intent) : null,
      why: !account ? "" : !provider ? "this wallet is no provider and no verified account of one" : provider.intents.includes(intent) ? `as ${provider.label ?? provider.address}` : "the provider is not a member of this intent",
    },
    {
      label: "ENSIP-28 consent for this wallet",
      ok: account && provider ? provider.verified.some((a) => isAddressEqual(a, account)) : null,
      why: account && provider ? "the provider's accounts record must list this wallet with a valid proof" : "",
    },
    {
      label: rules ? `At least the minimum bid (${formatUnits(rules.minBid, fmt.currencyDecimals)} ${fmt.symbol})` : "At least the minimum bid",
      ok: rules && amountUnits !== null ? amountUnits >= rules.minBid : null,
      why: rules ? "" : "the hook's rules could not be read",
    },
    {
      label: rules ? `Within the cap (${formatUnits(rules.cap, fmt.currencyDecimals)} ${fmt.symbol})` : "Within the cap",
      ok: rules && amountUnits !== null ? amountUnits <= rules.cap : null,
      why: "this bid alone; the hook also counts what the provider and its cluster committed before",
    },
    {
      label: "Max price above the clearing price",
      ok: snapped !== null && clearingQ96 !== null ? snapped > clearingQ96 && (floorQ96 === null || snapped >= floorQ96) : null,
      why: clearingQ96 !== null ? `clearing is ${q96ToPrice(clearingQ96, fmt.unitDecimals, fmt.currencyDecimals)}` : "",
    },
    { label: "Probation and score floor", ok: null, why: "checked by the hook through the connector" },
  ];

  const signIn = () => (document.querySelector(".signin > button") as HTMLButtonElement | null)?.click();

  async function send(steps: Step[]) {
    const hashes: string[] = [];
    for (const step of steps) hashes.push(await client!.sendTransaction({ account: account!, chain: client!.chain, to: step.to, data: step.data, value: step.value }));
    return hashes;
  }

  async function place() {
    if (!account || !provider || amountUnits === null) return;
    setBusy(true);
    setMessage(null);
    try {
      const steps = await prepareBid({ intent, bidder: account, owner: provider.address, amount: amountUnits.toString(), maxPrice });
      const hashes = await send(steps);
      setMessage({ tone: "good", text: `Sent ${hashes.length} transaction${hashes.length === 1 ? "" : "s"}: ${hashes.join(", ")}` });
    } catch (error) {
      setMessage({ tone: "bad", text: `Could not place the bid. ${failure(error)}` });
    } finally {
      setBusy(false);
    }
  }

  async function runFull() {
    if (!account || !provider) return;
    try {
      setFull(await checkEligibility({ intent, provider: provider.address, bidder: account, amount: amountUnits?.toString() }));
    } catch (error) {
      setFull(failure(error));
    }
  }

  const ready = !!account && onSepolia && open && !!provider && amountUnits !== null && snapped !== null;
  return (
    <section className="bid-panel" aria-labelledby="bid-title">
      <h2 id="bid-title">Bid for featured.{intent}</h2>
      <div className="field">
        <label htmlFor="bid-amount">Amount ({fmt.symbol})</label>
        <input id="bid-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="bid-price">Max price ({fmt.symbol} per unit)</label>
        <input id="bid-price" inputMode="decimal" autoComplete="off" value={maxPrice} placeholder={clearingQ96 !== null ? `above ${q96ToPrice(clearingQ96, fmt.unitDecimals, fmt.currencyDecimals)}` : ""} onChange={(e) => setMaxPrice(e.target.value)} aria-describedby="bid-snap" />
        <p id="bid-snap" className="hint">
          {snapped !== null ? `Snapped to the tick: ${q96ToPrice(snapped, fmt.unitDecimals, fmt.currencyDecimals)}` : maxPrice.trim() ? "Not a price" : "Rounded down to the auction's tick."}
        </p>
      </div>

      <h3 className="checks-title">Eligibility</h3>
      <ul className="checks">
        {checks.map((c) => (
          <li key={c.label} className={c.ok === null ? "check-unknown" : c.ok ? "check-ok" : "check-bad"}>
            <span className="check-mark" aria-hidden="true">
              {c.ok === null ? "·" : c.ok ? "✓" : "✕"}
            </span>
            <span>
              {c.label}
              <span className="sr-only">: {c.ok === null ? "not known here" : c.ok ? "met" : "not met"}</span>
              {c.why ? <span className="check-why">{c.why}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      {account && provider ? (
        <p className="hint">
          <button type="button" className="link-button" onClick={runFull}>
            Run the hook&rsquo;s full check
          </button>
          {typeof full === "string" ? <span className="check-why"> {full}</span> : null}
          {Array.isArray(full) ? <span className="check-why"> {full.filter((c) => !c.ok).length === 0 ? "every check passed" : full.filter((c) => !c.ok).map((c) => c.reason).join("; ")}</span> : null}
        </p>
      ) : null}

      {!account ? (
        <button type="button" className="button full" onClick={signIn}>
          Sign in to bid
        </button>
      ) : !onSepolia ? (
        <button type="button" className="button full" onClick={switchToSepolia}>
          Switch to Sepolia
        </button>
      ) : (
        <button type="button" className="button full" onClick={place} disabled={!ready || busy} aria-disabled={!ready || busy}>
          {busy ? "Preparing…" : "Place bid"}
        </button>
      )}
      <div aria-live="polite">{message ? <p className={message.tone === "bad" ? "bid-error" : "bid-ok"}>{message.text}</p> : null}</div>
      <p className="hint">Your wallet signs and sends each step. Ether8 never holds a key or moves funds.</p>
    </section>
  );
}

export function MyBids({ intent, bids, providers, fmt }: { intent: string; bids: TerminalBid[] | null; providers: PanelProvider[] | null; fmt: Fmt }) {
  const { account } = useWallet();
  const [note, setNote] = useState<string | null>(null);
  if (!account) return <p className="muted pad">Sign in to see your bids. Everything else here is readable without it.</p>;
  if (!bids) return <p className="muted pad">The bids could not be read.</p>;
  const provider = providerOf(account, providers);
  const mine = bids.filter((b) => isAddressEqual(b.owner, account) || (provider && isAddressEqual(b.owner, provider.address)));
  if (!mine.length) return <p className="muted pad">No bid in this sale is owned by this wallet or its provider.</p>;
  const act = async (bid: TerminalBid) => {
    try {
      await prepareExitAndClaim({ intent, owner: bid.owner, bidId: bid.id.toString() });
    } catch (error) {
      setNote(`Could not prepare an exit or claim. ${failure(error)}`);
    }
  };
  return (
    <>
      <table className="dense">
        <caption className="sr-only">Your bids in this sale</caption>
        <thead>
          <tr>
            <th scope="col">Bid</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col" className="num">
              Max price
            </th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {mine.map((b) => (
            <tr key={b.id.toString()}>
              <td className="mono">#{b.id.toString()}</td>
              <td className="num mono">{formatUnits(b.amount, fmt.currencyDecimals)}</td>
              <td className="num mono">{q96ToPrice(b.maxPriceQ96, fmt.unitDecimals, fmt.currencyDecimals)}</td>
              <td>{b.status}</td>
              <td>
                {b.status !== "claimed" ? (
                  <button type="button" className="link-button" onClick={() => act(b)}>
                    Exit or claim
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div aria-live="polite">{note ? <p className="bid-error">{note}</p> : null}</div>
    </>
  );
}

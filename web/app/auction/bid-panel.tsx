"use client";

// The bid panel and the visitor's own bids. Readable signed out; bidding needs a wallet on Sepolia.
// The eligibility list comes from the connector's check_eligibility (lib/connector.ts, this site's
// /mcp) once a wallet is signed in: the hook's own checks, probation and score floor included. Until
// then, or when the connector turns the check down, it shows what this page read on chain. The bid,
// exit and claim calldata come from the connector too; the wallet signs and sends each step.
import { useEffect, useState } from "react";
import { type Address, formatUnits, isAddressEqual, parseUnits } from "viem";
import { ConnectorRefused, type Eligibility, checkEligibility, prepareBid, prepareExitAndClaim } from "@/lib/connector";
import { priceToQ96, q96ToPrice, snapToTick } from "@/lib/price";
import type { TerminalBid } from "@/lib/terminal";
import { useWallet } from "../wallet";
import { StepProgress, errorText, useSteps } from "./steps";

export type PanelProvider = { address: Address; label: string | null; status: string; intents: string[]; verified: Address[] };
type Fmt = { unitDecimals: number; currencyDecimals: number; symbol: string };
type Rules = { scoreEpoch: bigint; probationEpochs: bigint; cap: bigint; minBid: bigint };
type Row = { label: string; ok: boolean | null; why: string };

/** The connector's check names (packages/connector/src/sale.ts), as the list shows them. */
const CHECK_LABELS: Record<string, string> = {
  auction_registered: "Auction registered with the hook",
  min_bid: "At least the minimum bid",
  live_provider: "Holds a live provider name",
  probation: "Past probation",
  score_floor: "Met the score floor",
  account_listed: "Wallet listed under ENSIP-28",
  consent: "ENSIP-28 consent verifies",
  provider_cap: "Within the provider cap",
  cluster_cap: "Within the cluster cap",
  routable: "Routed featured orders",
  hook_dry_run: "The hook admits the bid (dry run)",
};

type HookCheck = { state: "idle" } | { state: "loading" } | { state: "ok"; e: Eligibility } | { state: "refused"; code: string; reason: string } | { state: "error"; text: string };

/** The provider a wallet bids for: the provider itself, or one that lists it as a verified account. */
function providerOf(account: Address | null, providers: PanelProvider[] | null) {
  if (!account || !providers) return null;
  return providers.find((p) => isAddressEqual(p.address, account) || p.verified.some((a) => isAddressEqual(a, account))) ?? null;
}

/** What the connector's prepare_bid takes as a price (bid.ts bidSchema). */
const PRICE = /^\d{1,12}(\.\d{1,9})?$/;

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
  const { account, onSepolia, switchToSepolia } = useWallet();
  const [amount, setAmount] = useState(rules ? formatUnits(rules.minBid, fmt.currencyDecimals) : "");
  const [maxPrice, setMaxPrice] = useState("");
  const [hook, setHook] = useState<HookCheck>({ state: "idle" });
  const [again, setAgain] = useState(0);
  const { run, busy, start } = useSteps();

  let amountUnits: bigint | null = null;
  try {
    amountUnits = amount.trim() ? parseUnits(amount.trim(), fmt.currencyDecimals) : null;
  } catch {
    amountUnits = null;
  }
  const wanted = maxPrice.trim() ? priceToQ96(maxPrice, fmt.unitDecimals, fmt.currencyDecimals) : null;
  const snapped = wanted !== null && tickSpacing !== null ? snapToTick(wanted, tickSpacing) : null;
  const provider = providerOf(account, providers);
  // A wallet that is no known provider is checked as its own provider: the connector says why it fails.
  const owner = provider?.address ?? account;
  const amountKey = amountUnits?.toString() ?? "";

  // The hook's checks from the connector, for this wallet and amount; asked again as the amount settles.
  useEffect(() => {
    if (!account || !owner) return;
    let live = true;
    const timer = setTimeout(async () => {
      setHook({ state: "loading" });
      try {
        const e = await checkEligibility({ intent, provider: owner, bidder: account, amount: amountKey || undefined });
        if (live) setHook({ state: "ok", e });
      } catch (error) {
        if (!live) return;
        setHook(error instanceof ConnectorRefused ? { state: "refused", code: error.code, reason: error.reason } : { state: "error", text: errorText(error) });
      }
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [account, owner, intent, amountKey, again]);

  const priceRow: Row = {
    label: "Max price above the clearing price",
    ok: snapped !== null && clearingQ96 !== null ? snapped > clearingQ96 && (floorQ96 === null || snapped >= floorQ96) : null,
    why: clearingQ96 !== null ? `clearing is ${q96ToPrice(clearingQ96, fmt.unitDecimals, fmt.currencyDecimals)}` : "",
  };
  const base: Row[] = [
    { label: "Signed in on Sepolia", ok: !!account && onSepolia, why: !account ? "sign in with a browser wallet" : onSepolia ? "" : "switch the wallet to Sepolia" },
    { label: "Sale taking bids", ok: open, why: open ? "" : "no auction for this intent is open now" },
  ];
  const fromHook = hook.state === "ok";
  // What this page can check from its own reads; `null` is "not known here".
  const local: Row[] = [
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
  ];
  const notChecked =
    hook.state === "loading"
      ? "checking with the connector…"
      : hook.state === "refused"
        ? `not checked: ${hook.reason}`
        : hook.state === "error"
          ? `not checked: ${hook.text}`
          : "sign in to check with the connector";
  const checks: Row[] = fromHook
    ? [...base, ...hook.e.checks.map((c) => ({ label: CHECK_LABELS[c.check] ?? c.check, ok: c.ok, why: c.reason })), priceRow]
    : [...base, ...local, priceRow, { label: "Past probation", ok: null, why: notChecked }, { label: "Met the score floor", ok: null, why: notChecked }];

  const signIn = () => (document.querySelector(".signin > button") as HTMLButtonElement | null)?.click();

  function place() {
    if (!account || !owner || amountUnits === null) return;
    const units = amountUnits.toString();
    void start("the bid", async () => ({ steps: (await prepareBid({ intent, bidder: account, owner, amount: units, maxPrice })).steps, note: null }));
  }

  // The connector decides: a bid it would not prepare comes back refused, with its reasons.
  const ready = !!account && onSepolia && amountUnits !== null && amountUnits > 0n && PRICE.test(maxPrice.trim());

  // Signed out, the panel says only what to do and why.
  if (!account) {
    return (
      <section className="bid-panel" aria-labelledby="bid-title">
        <h2 id="bid-title">Bid for featured.{intent}</h2>
        <p className="bid-why">Only a listed provider&rsquo;s wallet can bid. It signs the bid itself; Ether8 never holds a key.</p>
        <button type="button" className="button full" onClick={signIn}>
          Sign in to bid
        </button>
      </section>
    );
  }

  // One line: eligible, or the first reason it is not. The full list is under Details.
  const failing = checks.find((c) => c.ok === false);
  const unknown = checks.find((c) => c.ok === null && c !== priceRow);
  const status = failing
    ? { tone: "bad", text: `Not eligible: ${failing.why || failing.label.toLowerCase()}` }
    : hook.state === "loading"
      ? { tone: "unknown", text: "Checking eligibility…" }
      : unknown
        ? { tone: "unknown", text: `Not fully checked: ${unknown.why || unknown.label.toLowerCase()}` }
        : { tone: "ok", text: "Eligible to bid" };

  return (
    <section className="bid-panel" aria-labelledby="bid-title">
      <h2 id="bid-title">Bid for featured.{intent}</h2>
      <div className="field">
        <label htmlFor="bid-amount">Amount ({fmt.symbol})</label>
        <input id="bid-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="bid-price">Max price ({fmt.symbol} per unit)</label>
        <input id="bid-price" inputMode="decimal" autoComplete="off" value={maxPrice} placeholder={clearingQ96 !== null ? `above ${q96ToPrice(clearingQ96, fmt.unitDecimals, fmt.currencyDecimals)}` : ""} onChange={(e) => setMaxPrice(e.target.value)} aria-describedby={maxPrice.trim() ? "bid-snap" : undefined} />
        {maxPrice.trim() ? (
          <p id="bid-snap" className="hint">
            {snapped !== null ? `Snapped to the tick: ${q96ToPrice(snapped, fmt.unitDecimals, fmt.currencyDecimals)}` : PRICE.test(maxPrice.trim()) ? "Snapped to the auction’s tick by the connector." : "Not a price"}
          </p>
        ) : null}
      </div>

      <p className={`bid-status check-${status.tone}`} aria-live="polite">
        <span className="check-mark" aria-hidden="true">
          {status.tone === "ok" ? "✓" : status.tone === "bad" ? "✕" : "·"}
        </span>
        <span>{status.text}</span>
      </p>
      <details className="bid-details">
        <summary>Details</summary>
        <p className="hint checks-source">
          {fromHook ? (
            <>From the connector&rsquo;s check_eligibility for sale {hook.e.saleEpoch}. </>
          ) : hook.state === "refused" ? (
            <>
              The connector did not run the hook&rsquo;s checks: {hook.reason} <span className="mono">({hook.code})</span>. Shown is what this page read.{" "}
            </>
          ) : hook.state === "error" ? (
            <>The connector could not be asked: {hook.text}. Shown is what this page read. </>
          ) : (
            <>What this page read on chain. </>
          )}
          {hook.state !== "loading" ? (
            <button type="button" className="link-button" onClick={() => setAgain((n) => n + 1)}>
              Check again
            </button>
          ) : null}
        </p>
        <ul className="checks" data-source={fromHook ? "connector" : "page"}>
          {checks.map((c) => (
            <li key={c.label} className={c.ok === null ? "check-unknown" : c.ok ? "check-ok" : "check-bad"}>
              <span className="check-mark" aria-hidden="true">
                {c.ok === null ? "·" : c.ok ? "✓" : "✕"}
              </span>
              <span>
                {c.label}
                <span className="sr-only">: {c.ok === null ? "not known" : c.ok ? "met" : "not met"}</span>
                {c.why ? <span className="check-why">{c.why}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      </details>

      {!onSepolia ? (
        <button type="button" className="button full" onClick={switchToSepolia}>
          Switch to Sepolia
        </button>
      ) : (
        <button type="button" className="button full" onClick={place} disabled={!ready || busy} aria-disabled={!ready || busy}>
          {busy ? (run.phase === "preparing" ? "Preparing…" : "Sending…") : "Place bid"}
        </button>
      )}
      <StepProgress run={run} done="The bid is placed." />
    </section>
  );
}

export function MyBids({ intent, saleEpoch, bids, providers, fmt }: { intent: string; saleEpoch?: string; bids: TerminalBid[] | null; providers: PanelProvider[] | null; fmt: Fmt }) {
  const { account, onSepolia } = useWallet();
  const { run, busy, start } = useSteps();
  const [acting, setActing] = useState<string | null>(null);
  if (!account) return <p className="muted pad">Sign in to see your bids. Everything else here is readable without it.</p>;
  if (!bids) return <p className="muted pad">The bids could not be read.</p>;
  const provider = providerOf(account, providers);
  const mine = bids.filter((b) => isAddressEqual(b.owner, account) || (provider && isAddressEqual(b.owner, provider.address)));
  if (!mine.length) return <p className="muted pad">No bid in this sale is owned by this wallet or its provider.</p>;
  // Anyone may send an exit or a claim; the units and refunds go to the bid's owner.
  const act = (bid: TerminalBid) => {
    const bidId = bid.id.toString();
    setActing(bidId);
    void start(`the exit or claim of bid #${bidId}`, async () => {
      const p = await prepareExitAndClaim({ intent, bidId, saleEpoch });
      // not ready: the auction is checkpointed to its end first, and the exit is prepared after
      return { steps: p.steps, note: p.ready ? null : "The auction is now checkpointed to its end; press Exit or claim again for the exit itself." };
    });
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
                  <button type="button" className="link-button" onClick={() => act(b)} disabled={busy || !onSepolia} title={onSepolia ? undefined : "switch the wallet to Sepolia"}>
                    Exit or claim
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {acting ? <StepProgress run={run} done={`Every step for bid #${acting} is mined.`} /> : null}
    </>
  );
}

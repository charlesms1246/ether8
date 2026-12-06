// Shared presentation pieces. Server components only; no client JavaScript is needed.
import Link from "next/link";
import type { ReactNode } from "react";
import { formatUnits } from "viem";
import { EXPLORER } from "@/lib/chain";

export function Section({
  id,
  title,
  intro,
  level = 2,
  children,
}: {
  id: string;
  title: string;
  intro?: ReactNode;
  /** The heading level: 2 on a page, 3 inside the answer card's Details. */
  level?: 2 | 3;
  children: ReactNode;
}) {
  const H = level === 3 ? "h3" : "h2";
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="section">
      <H id={`${id}-title`}>{title}</H>
      {intro ? <p className="intro">{intro}</p> : null}
      {children}
    </section>
  );
}

export function Unavailable({ what, reason }: { what: string; reason: string }) {
  return (
    <div role="status" className="unavailable">
      <strong>{what}: data unavailable.</strong> <span>{reason}</span>
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p role="status" aria-live="polite" className="muted">
      Reading {what} from Sepolia…
    </p>
  );
}

export function Addr({ address, label }: { address: string | null | undefined; label?: string | null }) {
  if (!address) return <span className="muted">none</span>;
  const short = `${address.slice(0, 6)}…${address.slice(-4)}`;
  return (
    <a className="mono" href={`${EXPLORER}/address/${address}`} title={address} rel="noreferrer" target="_blank">
      {label ? (
        <>
          {label} <span className="muted">({short})</span>
        </>
      ) : (
        short
      )}
      <span className="sr-only"> (opens the block explorer)</span>
    </a>
  );
}

export function Tx({ hash }: { hash: string }) {
  return (
    <a className="mono" href={`${EXPLORER}/tx/${hash}`} title={hash} rel="noreferrer" target="_blank">
      {hash.slice(0, 10)}…<span className="sr-only"> (transaction, opens the block explorer)</span>
    </a>
  );
}

export function Block({ n }: { n: bigint | number }) {
  return (
    <a className="mono" href={`${EXPLORER}/block/${n}`} rel="noreferrer" target="_blank">
      #{n.toString()}
    </a>
  );
}

export function NameLink({ name, label }: { name: string; /** Shown instead of the full name. */ label?: string }) {
  return (
    <Link className="mono" href={`/?q=${encodeURIComponent(name)}`} title={label ? name : undefined}>
      {label ?? name}
    </Link>
  );
}

export type Tone = "good" | "bad" | "warn" | "neutral";

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function KV({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export const bps = (weight: number | bigint) => `${(Number(weight) / 100).toFixed(2)}%`;

export function Weights({ weights, labels }: { weights: { address: string; weight: number }[]; labels?: Map<string, string> }) {
  return (
    <ul className="weights">
      {weights.map((w) => (
        <li key={w.address}>
          <Addr address={w.address} label={labels?.get(w.address)} />{" "}
          <span className="bar" aria-hidden="true">
            <span style={{ width: `${Number(w.weight) / 100}%` }} />
          </span>{" "}
          <span className="mono">{bps(w.weight)}</span>
        </li>
      ))}
    </ul>
  );
}

export function time(seconds: bigint | number | null | undefined) {
  if (seconds === null || seconds === undefined) return "none";
  return `${new Date(Number(seconds) * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

/** A readable amount with its raw integer kept beside it. */
export function Amount({ value, decimals, unit, raw }: { value: bigint | null | undefined; decimals: number; unit: string; raw: string }) {
  if (value === null || value === undefined) return <span className="muted">unavailable</span>;
  return (
    <span>
      {formatUnits(value, decimals)} {unit} <span className="muted small mono">({value.toString()} {raw})</span>
    </span>
  );
}

/**
 * A CCA Q96 price (currency base units per unit base unit, times 2^96) as currency per whole unit,
 * with the raw integer kept beside it.
 */
export function Q96({ value, unitDecimals, currency }: { value: bigint | null | undefined; unitDecimals: number | null; currency: { symbol: string; decimals: number } | null }) {
  if (value === null || value === undefined) return <span className="muted">unavailable</span>;
  const raw = <span className="muted small mono">(Q96 {value.toString()})</span>;
  if (unitDecimals === null || !currency) return raw;
  const perUnit = (value * 10n ** BigInt(unitDecimals)) >> 96n;
  return (
    <span>
      {formatUnits(perUnit, currency.decimals)} {currency.symbol} per unit {raw}
    </span>
  );
}

export const units = (value: bigint | null | undefined, decimals: number) =>
  value === null || value === undefined ? "none" : formatUnits(value, decimals);

/** A horizontally scrolling table: focusable so keyboard users can scroll it, and named. */
export function TableWrap({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}

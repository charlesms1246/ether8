// Which storage writes to the name tree are expected. A write is expected only when the
// transaction that made it matches a known flow: its `to`, its function selector and, where the
// flow needs it, its sender. The block access list says which transaction wrote (its index); the
// block's transactions say what that transaction was. Anything else is an alarm.
import { type Address, type Hex } from "viem";
import type { BlockAccessList } from "./bal.ts";

export type Role =
  | "root-registry"
  | "provider-registry"
  | "title-registry"
  | "title-resolver"
  | "provider-resolver"
  | "alias-manager"
  | "title-awarder"
  | "search-resolver"
  /** The root name's entry in the .eth registry. */
  | "eth-anchor";

export type Watched = {
  address: Address;
  role: Role;
  /** For a title registry. */
  intent?: string;
  /** For a provider resolver: the provider's account and label. */
  provider?: Address;
  label?: string;
};

/** A known flow. `from: "any"` is for permissionless calls, which the contract itself guards. */
export type Rule = {
  name: string;
  to: Address;
  selectors: readonly Hex[];
  from: readonly Address[] | "any";
  /** The watched addresses this flow may write. */
  writes: readonly Address[];
  /** Whether it may also deploy code there. */
  code?: boolean;
  /** If set, only these slots (derived from the transaction itself) are explained. */
  slots?: (tx: Tx) => Hex[] | undefined;
};

/** The root name's entry in the .eth registry: two packed slots, read from chain. */
export type Anchor = {
  address: Address;
  /** `{eacVersionId, tokenVersionId, subregistry}` */
  subregistrySlot: Hex;
  /** `{expiry, resolver}` */
  resolverSlot: Hex;
  subregistry: Address;
  resolver: Address;
};

export type TimingTarget = {
  name: string;
  address: Address;
  /** Only these slots count; all of them if absent. */
  slots?: readonly Hex[];
  /** Seconds of the cycle whose phase is recorded (the epoch, or an auction's interval). */
  period?: number;
};

export type WatchSet = {
  /** Lower-case address to what it is. */
  watched: Map<Address, Watched>;
  rules: Rule[];
  /** ENSIP-28 accounts (lower case) to the providers that list them. */
  consentAccounts: Map<Address, Address[]>;
  timing: TimingTarget[];
  /** For `SeedDegraded`. */
  scoreBook?: Address;
  /** Addresses whose writes mean the watch set should be read again. */
  reloadOn: Address[];
  anchor?: Anchor;
  /** Planned calls are only honoured from this account. */
  operator?: Address;
};

/** Whether `tx` is an operator call announced in advance (the planned-calls file). */
export type Planned = (tx: Tx) => boolean;

export type Tx = { index: number; hash: Hex; from: Address; to: Address | null; input: Hex };
export type BlockInfo = { number: bigint; hash: Hex; timestamp: bigint };

export type AlarmKind = "unexpected_write" | "code_change" | "implementation_changed" | "seed_degraded" | "anchor_changed";

/** A finding, before the store gives it a sequence number. */
export type Finding = {
  kind: AlarmKind | "consent_invalidated";
  block: number;
  timestamp: number;
  address: Address;
  slot: Hex | null;
  value: Hex | null;
  tx: Hex | null;
  txIndex: number | null;
  from: Address | null;
  to: Address | null;
  selector: Hex | null;
  reason: string;
  /** Whether a buyer must stop routing on it while it is open. */
  blocking: boolean;
  role?: Role;
  intent?: string;
  provider?: Address;
  label?: string;
  /** Expected writes that still matter to a buyer's cache: the flow that explained them. */
  rule?: string;
};

export type TimingRow = {
  block: number;
  timestamp: number;
  target: string;
  address: Address;
  /** Null for reads: a block access list does not say which transaction read a slot. */
  txIndex: number | null;
  tx: Hex | null;
  from: Address | null;
  selector: Hex | null;
  writes: number;
  reads: number;
  /** Seconds into the target's cycle at the block's timestamp. */
  phase: number | null;
};

/** keccak256("eip1967.proxy.implementation") - 1 */
export const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const lower = (a: string) => a.toLowerCase() as Address;
const selectorOf = (input: Hex): Hex | null => (input.length >= 10 ? (input.slice(0, 10).toLowerCase() as Hex) : null);

/** The rule that explains a write by `tx` to `address`, if any. */
export function explain(rules: readonly Rule[], tx: Tx, address: Address, code: boolean, slot?: Hex): Rule | undefined {
  if (!tx.to) return undefined;
  const to = lower(tx.to);
  const from = lower(tx.from);
  const selector = selectorOf(tx.input);
  return rules.find(
    (r) =>
      lower(r.to) === to &&
      (r.selectors.length === 0 || (selector !== null && r.selectors.some((s) => s.toLowerCase() === selector))) &&
      (r.from === "any" || r.from.some((f) => lower(f) === from)) &&
      r.writes.some((w) => lower(w) === address) &&
      (!code || r.code === true) &&
      (!r.slots || (slot !== undefined && (r.slots(tx) ?? []).some((s) => s.toLowerCase() === slot))),
  );
}

export type Classified = { findings: Finding[]; timing: TimingRow[]; reload: boolean };

/** The 20-byte address packed at bits 64..223 of a storage word (after two uint32s, or a uint64). */
export const packedAddress = (word: Hex) => lower(`0x${word.slice(2).padStart(64, "0").slice(64 - 56, 64 - 16)}`);

export function classify(
  block: BlockInfo,
  bal: BlockAccessList,
  txs: readonly Tx[],
  ws: WatchSet,
  planned: Planned = () => false,
): Classified {
  const findings: Finding[] = [];
  const timing: TimingRow[] = [];
  const blockNumber = Number(block.number);
  const timestamp = Number(block.timestamp);
  const txAt = (index: number) => (index >= 1 && index <= txs.length ? txs[index - 1] : undefined);
  const base = (address: Address, index: number | null, w?: Watched) => {
    const tx = index === null ? undefined : txAt(index);
    return {
      block: blockNumber,
      timestamp,
      address,
      tx: tx?.hash ?? null,
      txIndex: index === null ? null : index - 1,
      from: tx ? lower(tx.from) : null,
      to: tx?.to ? lower(tx.to) : null,
      selector: tx ? selectorOf(tx.input) : null,
      role: w?.role,
      intent: w?.intent,
      provider: w?.provider,
      label: w?.label,
    };
  };
  const reloadOn = new Set(ws.reloadOn.map(lower));
  let reload = false;

  for (const entry of bal) {
    const address = lower(entry.address);
    if (reloadOn.has(address) && (entry.storageChanges.length > 0 || entry.codeChanges.length > 0)) reload = true;

    // ENSIP-28 freshness: an account's code decides how its consent is checked (ERC-1271 or
    // ecrecover), so any code change, an EIP-7702 delegation included, voids cached verdicts.
    for (const c of entry.codeChanges) {
      for (const provider of ws.consentAccounts.get(address) ?? []) {
        findings.push({
          ...base(address, c.index),
          kind: "consent_invalidated",
          slot: null,
          value: null,
          reason: `code of listed account changed (provider ${provider})`,
          blocking: false,
          provider,
        });
      }
    }

    // The root name's entry: its resolver and subregistry must stay those of the tree. Its expiry
    // and versions may change (a renewal), and the rest of that registry is not ours.
    const anchor = ws.anchor;
    if (anchor && lower(anchor.address) === address) {
      for (const s of entry.storageChanges) {
        const which = s.slot === anchor.subregistrySlot.toLowerCase() ? "subregistry" : s.slot === anchor.resolverSlot.toLowerCase() ? "resolver" : null;
        if (!which) continue;
        for (const change of s.changes) {
          const now = packedAddress(change.value);
          if (now === lower(anchor[which])) continue;
          const tx = txAt(change.index);
          if (tx && planned(tx)) continue;
          findings.push({
            ...base(address, change.index, { address, role: "eth-anchor" }),
            kind: "anchor_changed",
            slot: s.slot,
            value: change.value,
            reason: `root name ${which} changed to ${now} (was ${lower(anchor[which])}) outside a planned operator call`,
            blocking: true,
          });
        }
      }
      reload = reload || entry.storageChanges.some((s) => s.slot === anchor.subregistrySlot.toLowerCase() || s.slot === anchor.resolverSlot.toLowerCase());
    }

    const w = ws.watched.get(address);
    if (w) {
      for (const s of entry.storageChanges) {
        for (const change of s.changes) {
          const tx = txAt(change.index);
          const rule = tx ? explain(ws.rules, tx, address, false, s.slot) : undefined;
          let kind: AlarmKind | undefined;
          let reason: string;
          if (s.slot === IMPLEMENTATION_SLOT) {
            // set once, by the transaction that deploys the proxy; no flow upgrades the tree
            const deployed = entry.codeChanges.some((c) => c.index === change.index);
            const deploy = tx && deployed ? explain(ws.rules, tx, address, true) : undefined;
            if (deploy) {
              reason = `expected: ${deploy.name}`;
            } else {
              kind = "implementation_changed";
              reason = "EIP-1967 implementation slot written outside the proxy's deployment";
            }
          } else if (!tx) {
            kind = "unexpected_write";
            reason = change.index === 0 ? "written before the first transaction" : "written after the last transaction";
          } else if (!rule && planned(tx)) {
            reason = "expected: planned operator call";
          } else if (!rule) {
            kind = "unexpected_write";
            reason = `no known flow: to ${tx.to ?? "(create)"}, selector ${selectorOf(tx.input) ?? "(none)"}, from ${lower(tx.from)}`;
          } else {
            reason = `expected: ${rule.name}`;
          }
          if (kind) {
            findings.push({ ...base(address, change.index, w), kind, slot: s.slot, value: change.value, reason, blocking: true });
          } else if (w.role === "provider-resolver" && rule) {
            // An expected change to a provider's records still voids its cached consents.
            findings.push({
              ...base(address, change.index, w),
              kind: "consent_invalidated",
              slot: s.slot,
              value: change.value,
              reason: `provider records written (${rule!.name})`,
              blocking: false,
              rule: rule!.name,
            });
          }
        }
      }
      for (const c of entry.codeChanges) {
        const tx = txAt(c.index);
        const rule = tx ? explain(ws.rules, tx, address, true) : undefined;
        if (rule || (tx && planned(tx))) continue;
        findings.push({
          ...base(address, c.index, w),
          kind: "code_change",
          slot: null,
          value: null,
          reason: tx ? `code changed outside a known deployment (to ${tx.to ?? "(create)"})` : "code changed outside a transaction",
          blocking: true,
        });
      }
    }

    for (const t of ws.timing) {
      if (lower(t.address) !== address) continue;
      const slots = t.slots ? new Set(t.slots.map((s) => s.toLowerCase())) : undefined;
      const counted = (slot: Hex) => !slots || slots.has(slot);
      const byIndex = new Map<number, number>();
      for (const s of entry.storageChanges) {
        if (!counted(s.slot)) continue;
        for (const c of s.changes) byIndex.set(c.index, (byIndex.get(c.index) ?? 0) + 1);
      }
      const reads = entry.storageReads.filter(counted).length;
      const phase = t.period ? timestamp % t.period : null;
      for (const [index, writes] of [...byIndex].sort((a, b) => a[0] - b[0])) {
        const tx = txAt(index);
        timing.push({
          block: blockNumber,
          timestamp,
          target: t.name,
          address,
          txIndex: index - 1,
          tx: tx?.hash ?? null,
          from: tx ? lower(tx.from) : null,
          selector: tx ? selectorOf(tx.input) : null,
          writes,
          reads: 0,
          phase,
        });
      }
      if (reads > 0) {
        timing.push({ block: blockNumber, timestamp, target: t.name, address, txIndex: null, tx: null, from: null, selector: null, writes: 0, reads, phase });
      }
    }
  }
  return { findings, timing, reload };
}

// The scorebook: epochs, the floor, and per-provider scores from `Scored` events.
import "server-only";
import { type Address, getAddress } from "viem";
import { providerBookAbi, scoreBookAbi, scored } from "./abi";
import { type LogScan, client, scanLogs } from "./chain";
import type { Tree } from "./tree";

/** How many closed epochs of `Scored` events are shown. */
export const SCORE_HISTORY = 8;

export type Scorebook = {
  currentEpoch: bigint;
  lastClosed: bigint;
  floor: number;
  epochSeconds: number;
  commitWindow: number;
  revealEnd: number;
  probersPerProvider: number;
  minReveals: number;
  /** Epochs shown, newest first. */
  epochs: bigint[];
  rows: { provider: Address; scores: Record<string, { score: number; reveals: bigint } | undefined>; onChain: number | null }[];
  scan: Omit<LogScan, "logs">;
  timestamp: bigint;
};

export async function readScores(tree: Tree): Promise<Scorebook> {
  const c = client();
  const read = <T>(functionName: string, args: readonly unknown[] = []) =>
    c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: functionName as never, args: args as never }) as Promise<T>;
  const [block, currentEpoch, lastClosed, floor, epochSeconds, commitWindow, revealEnd, probers, minReveals, active] = await Promise.all([
    c.getBlock(),
    read<bigint>("currentEpoch"),
    read<bigint>("lastClosed"),
    read<number>("FLOOR"),
    read<number>("EPOCH_SECONDS"),
    read<number>("COMMIT_WINDOW"),
    read<number>("REVEAL_END"),
    read<number>("PROBERS_PER_PROVIDER"),
    read<number>("MIN_REVEALS"),
    c.readContract({ address: tree.providerBook, abi: providerBookAbi, functionName: "providers" }),
  ]);

  // Scores are written when an epoch closes, a little after it ends. Look back far enough for
  // SCORE_HISTORY closes at the slowest block time Sepolia has, and no further.
  const blocksPerEpoch = BigInt(Math.ceil(epochSeconds / 12));
  const span = blocksPerEpoch * BigInt(SCORE_HISTORY + 2) * 2n;
  const fromBlock = block.number > span ? block.number - span : 0n;
  const scan = await scanLogs({ address: tree.scoreBook, events: [scored], fromBlock, toBlock: block.number });

  const epochs: bigint[] = [];
  for (let e = lastClosed; e >= 0n && epochs.length < SCORE_HISTORY; e--) epochs.push(e);
  const shown = new Set(epochs.map(String));
  const byProvider = new Map<Address, Scorebook["rows"][number]["scores"]>();
  for (const p of active) byProvider.set(getAddress(p), {});
  for (const log of scan.logs) {
    const epoch = String(log.args.epoch);
    if (!shown.has(epoch)) continue;
    const provider = getAddress(log.args.provider as Address);
    const row = byProvider.get(provider) ?? {};
    row[epoch] = { score: Number(log.args.score), reveals: log.args.reveals as bigint };
    byProvider.set(provider, row);
  }

  // The stored score of the last closed epoch, as a cross-check of the events.
  const providers = [...byProvider.keys()];
  const stored = await c.multicall({
    contracts: providers.map((p) => ({
      address: tree.scoreBook,
      abi: scoreBookAbi,
      functionName: "scoreOf" as const,
      args: [p, lastClosed] as const,
    })),
    allowFailure: true,
  });

  return {
    currentEpoch,
    lastClosed,
    floor: Number(floor),
    epochSeconds: Number(epochSeconds),
    commitWindow: Number(commitWindow),
    revealEnd: Number(revealEnd),
    probersPerProvider: Number(probers),
    minReveals: Number(minReveals),
    epochs,
    rows: providers.map((provider, i) => {
      const r = stored[i];
      const known = r.status === "success" && (r.result as readonly [number, boolean])[1];
      return {
        provider,
        scores: byProvider.get(provider)!,
        onChain: known ? Number((r.result as readonly [number, boolean])[0]) : null,
      };
    }),
    scan: { from: scan.from, to: scan.to, source: scan.source },
    timestamp: block.timestamp,
  };
}

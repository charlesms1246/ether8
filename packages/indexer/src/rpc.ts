// Keyless JSON-RPC reads in batches: one HTTP request at a time, with the backoff of `postJson`.
import { postJson } from "./http.ts";

const RPC_PAUSE_MS = 100;

export type RpcCall = { method: string; params: unknown[] };
export type RpcResult = { result?: any; error?: unknown };

/** The results of a batch in call order; a call the node left out reads as an error. */
export async function rpcBatch(url: string, calls: RpcCall[], maxBytes?: number): Promise<RpcResult[]> {
  if (calls.length === 0) return [];
  const body = calls.map((c, i) => ({ jsonrpc: "2.0", id: i, ...c }));
  const res = await postJson(url, body, RPC_PAUSE_MS, maxBytes);
  if (!Array.isArray(res)) throw new Error(`RPC batch answered ${JSON.stringify(res).slice(0, 200)}`);
  const byId = new Map(res.map((r: any) => [r?.id, r]));
  return calls.map((_, i) => byId.get(i) ?? { error: "missing" });
}

export function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

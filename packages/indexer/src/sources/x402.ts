// CDP Bazaar and Circle discovery both serve x402 v2 resource lists paged by limit/offset.
import { getJson } from "../http.ts";
import { type Entry, intentFor, makeEntry, schemaHash } from "../entry.ts";

type Accept = { amount?: string; asset?: string; network?: string; payTo?: string };

export async function* offsetPages(base: string, pageSize: number, maxPages: number): AsyncIterable<unknown[]> {
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const data = await getJson(`${base}?limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(data?.items)) throw new Error(`no items array from ${base}`);
    const items: unknown[] = data.items;
    if (items.length === 0) return;
    yield items;
    // The server may cap the page below the requested size.
    offset += items.length;
    if (typeof data.pagination?.total === "number" && offset >= data.pagination.total) return;
  }
}

export function normaliseX402(
  source: string,
  item: { resource?: string; accepts?: Accept[] },
  description: string,
  ioSchema: unknown,
): Entry | null {
  if (typeof item.resource !== "string") return null;
  const accepts = item.accepts ?? [];
  const first = accepts[0];
  const networks = [...new Set(accepts.map((a) => a.network).filter((n) => typeof n === "string"))];
  return makeEntry({
    source,
    endpoint: item.resource,
    networks,
    price:
      first?.amount && first.asset && first.network
        ? { amount: first.amount, asset: first.asset, network: first.network }
        : undefined,
    payTo: first?.payTo,
    ioSchemaHash: schemaHash(ioSchema),
    description,
    intent: intentFor(description),
  });
}

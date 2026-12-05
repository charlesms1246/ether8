import { getJson } from "../http.ts";
import { type Source, intentFor, makeEntry } from "../entry.ts";

const URL_ = "https://api.llama.fi/protocols";
// The API returns one array; it is handed on in slices so --max-pages bounds the work.
const PAGE = 100;

// DefiLlama categories that name a dictionary action outright.
const CATEGORY_ACTION: Record<string, string> = {
  Dexs: "swap",
  "DEX Aggregator": "swap",
  Lending: "lend",
  Derivatives: "perp",
  Bridge: "bridge",
  "Canonical Bridge": "bridge",
  "Cross Chain Bridge": "bridge",
  "Prediction Market": "market",
};

export const defillama: Source = {
  name: "defillama",
  async *pages(maxPages) {
    const all: unknown = await getJson(URL_);
    if (!Array.isArray(all)) throw new Error(`no protocol array from ${URL_}`);
    for (let page = 0; page < maxPages && page * PAGE < all.length; page++) {
      yield all.slice(page * PAGE, (page + 1) * PAGE);
    }
  },
  normalise(item) {
    if (typeof item?.slug !== "string") return null;
    const description: string = item.description ?? "";
    const action = CATEGORY_ACTION[item.category];
    let host = "";
    try {
      host = new URL(item.url).host;
    } catch {}
    return makeEntry({
      source: "defillama",
      endpoint: item.slug,
      host,
      networks: Array.isArray(item.chains) ? item.chains : [],
      description,
      intent: intentFor(`${item.name ?? ""} ${item.category ?? ""} ${description}`, action),
    });
  },
};

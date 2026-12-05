import type { Source } from "../entry.ts";
import { normaliseX402, offsetPages } from "./x402.ts";

const BASE = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources";

export const cdp: Source = {
  name: "cdp",
  pages: (maxPages) => offsetPages(BASE, 100, maxPages),
  normalise: (item) => normaliseX402("cdp", item, item.description ?? "", item.extensions?.bazaar?.schema),
};

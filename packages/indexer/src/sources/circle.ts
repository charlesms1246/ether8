import type { Source } from "../entry.ts";
import { normaliseX402, offsetPages } from "./x402.ts";

const BASE = "https://api.circle.com/v2/x402/discovery/resources";

export const circle: Source = {
  name: "circle",
  pages: (maxPages) => offsetPages(BASE, 100, maxPages),
  normalise(item) {
    const meta = item.metadata ?? {};
    const schema = meta.input || meta.output ? { input: meta.input, output: meta.output } : undefined;
    return normaliseX402("circle", item, meta.description ?? item.description ?? "", schema);
  },
};

// Every canonical intent the published dictionary spells without attributes: each action with each
// ordered run of distinct assets its bounds allow. Same rule as packages/indexer/src/sources/ether8.ts
// (`dictionaryIntents`), which that package does not export.
import { DICTIONARY, parseName } from "@ether8/names";

export function dictionaryIntents(): string[] {
  const assets = Object.keys(DICTIONARY.assets);
  const runs = (n: number): string[][] =>
    n === 0 ? [[]] : runs(n - 1).flatMap((run) => assets.filter((a) => !run.includes(a)).map((a) => [...run, a]));
  const intents = new Set<string>();
  for (const [action, { minAssets, maxAssets }] of Object.entries(DICTIONARY.actions)) {
    for (let n = minAssets; n <= maxAssets; n++) {
      for (const run of runs(n)) {
        const parsed = parseName(`${[action, ...run].join("-")}.${DICTIONARY.root}`);
        if (parsed.match) intents.add(parsed.intent);
      }
    }
  }
  return [...intents].sort();
}

// Cached entry points for the pages. Every read is live and kept for at most a few seconds
// (the "chain" profile in next.config.ts); a failure is returned as a shown reason, never as data.
import "server-only";
import { cacheLife } from "next/cache";
import { connection } from "next/server";
import { readAuction } from "./auction";
import { attempt } from "./chain";
import { readProviders } from "./providers";
import { readRoute } from "./route";
import { readScores } from "./scores";
import { search } from "./search";
import { readTitles } from "./titles";
import { discoverTree } from "./tree";

export async function liveTree() {
  "use cache";
  cacheLife("chain");
  return attempt(discoverTree);
}

async function withTree<T>(read: (tree: Awaited<ReturnType<typeof discoverTree>>) => Promise<T>) {
  const tree = await liveTree();
  if (!tree.ok) return { ok: false as const, error: `tree not discovered: ${tree.error}` };
  return attempt(() => read(tree.value));
}

export async function liveTitles() {
  "use cache";
  cacheLife("chain");
  return withTree(readTitles);
}

export async function liveScores() {
  "use cache";
  cacheLife("chain");
  return withTree(readScores);
}

export async function liveProviders() {
  "use cache";
  cacheLife("chain");
  return withTree(readProviders);
}

export async function liveRoute() {
  "use cache";
  cacheLife("chain");
  return withTree(readRoute);
}

export async function liveAuction() {
  "use cache";
  cacheLife("chain");
  return withTree(readAuction);
}

/** Only names that are exactly canonical are cached, so arbitrary input never fills the cache. */
export async function liveCanonicalSearch(name: string) {
  "use cache";
  cacheLife("chain");
  return attempt(() => search(name, name));
}

/** Any other valid name: resolved per request, within a bound. */
const SEARCH_TIMEOUT_MS = 25_000;

export async function searchOnce(query: string, name: string) {
  // Uncached chain I/O belongs to the request, not to a prerender.
  await connection();
  return attempt(() =>
    Promise.race([
      search(query, name),
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error("the lookup timed out")), SEARCH_TIMEOUT_MS)),
    ]),
  );
}

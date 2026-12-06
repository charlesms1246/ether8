// Cached entry points for the pages. Every read is live and kept for at most a few seconds
// (the "chain" profile in next.config.ts). A failure is thrown out of the cached function, so it
// is never cached, and returned to the page as a shown reason, never as data.
import "server-only";
import { type Answer, resolve as sdkResolve } from "@ether8/sdk";
import type { Address } from "viem";
import { cacheLife } from "next/cache";
import { connection } from "next/server";
import { readAuction } from "./auction";
import { type Result, Unavailable, attempt, describe } from "./chain";
import { config } from "./config";
import { SIGNAL_LOOKBACK, type Signals, probeMcp, readMarket, readSignals, readWhy } from "./provider-console";
import { readProviderLabels, readProviders } from "./providers";
import { readRoute } from "./route";
import { readScores } from "./scores";
import { readTerminal } from "./terminal";
import { search } from "./search";
import { readTitles } from "./titles";
import { type Tree, discoverTree } from "./tree";

async function cachedTree() {
  "use cache";
  cacheLife("chain");
  return discoverTree();
}

export const liveTree = () => attempt(cachedTree);

async function tree(): Promise<Tree> {
  try {
    return await cachedTree();
  } catch (error) {
    throw new Unavailable(`tree not discovered: ${describe(error)}`);
  }
}

async function cachedTitles() {
  "use cache";
  cacheLife("chain");
  return readTitles(await tree());
}

async function cachedScores() {
  "use cache";
  cacheLife("chain");
  return readScores(await tree());
}

async function cachedProviders() {
  "use cache";
  cacheLife("chain");
  return readProviders(await tree());
}

async function cachedProviderAccounts() {
  "use cache";
  cacheLife("chain");
  return readProviders(await tree(), { agents: false });
}

async function cachedProviderLabels() {
  "use cache";
  cacheLife("chain");
  return readProviderLabels(await tree());
}

async function cachedRoute() {
  "use cache";
  cacheLife("chain");
  return readRoute(await tree());
}

async function cachedAuction() {
  "use cache";
  cacheLife("chain");
  return readAuction(await tree());
}

async function cachedTerminal(intent: string) {
  "use cache";
  cacheLife("chain");
  return readTerminal(await cachedAuction(), intent);
}

export const liveTitles = () => attempt(cachedTitles);
/** Only an intent of the tree reaches this, so the cache is bounded by the tree. */
export const liveTerminal = (intent: string) => attempt(() => cachedTerminal(intent));
export const liveScores = () => attempt(cachedScores);
export const liveProviders = () => attempt(cachedProviders);
/** Address to provider label and name only: what the search page needs, at the cost of one log scan. */
/** Providers with their accounts verified but no ENSIP-25 link: the search page's chain scope. */
export const liveProviderAccounts = () => attempt(cachedProviderAccounts);
export const liveProviderLabels = () => attempt(cachedProviderLabels);
export const liveRoute = () => attempt(cachedRoute);
export const liveAuction = () => attempt(cachedAuction);

/** Any lookup is bounded below the pages' 30 s maxDuration. */
const SEARCH_TIMEOUT_MS = 25_000;

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Unavailable("the lookup timed out")), SEARCH_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Only names that are exactly canonical are cached, so arbitrary input never fills the cache. */
async function cachedCanonicalSearch(name: string) {
  "use cache";
  cacheLife("chain");
  return bounded(search(name, name));
}

export const liveCanonicalSearch = (name: string) => attempt(() => cachedCanonicalSearch(name));

/** Any other valid name: resolved per request, within a bound. */
export async function searchOnce(query: string, name: string) {
  // Uncached chain I/O belongs to the request, not to a prerender.
  await connection();
  return attempt(() => bounded(search(query, name)));
}

/**
 * The SDK's verdict on a title's exact canonical name, with search off: read on chain only, so a
 * title with no record reads as unresolved without a gateway round trip. Only canonical title
 * names (dictionary qualifier x a parsed intent) reach this, so the cache stays bounded.
 */
async function cachedTitleAnswer(name: string): Promise<Answer> {
  "use cache";
  cacheLife("chain");
  const cfg = config();
  if (!cfg.universalResolver) throw new Unavailable("ENS_UNIVERSAL_RESOLVER is not configured");
  let last = "no RPC endpoint is configured";
  for (const rpcUrl of cfg.rpcUrls) {
    try {
      return await sdkResolve(name, { rpcUrl, universalResolver: cfg.universalResolver, search: false });
    } catch (error) {
      last = describe(error);
    }
  }
  throw new Unavailable(last);
}

/** Every title in one parallel batch, each failing on its own. */
export const liveTitleAnswers = (names: string[]) =>
  Promise.all(names.map((name) => attempt(() => bounded(cachedTitleAnswer(name)))));

// The provider console. Each is keyed by a provider the live listing returned (or its endpoint
// record), never by raw input, so the caches stay bounded by the ProviderBook.
async function cachedMarket(provider: Address) {
  "use cache";
  cacheLife("chain");
  return readMarket(await tree(), provider);
}

async function cachedWhy(provider: Address, epoch: bigint) {
  "use cache";
  cacheLife("chain");
  return readWhy(await tree(), provider, epoch);
}

async function cachedMcp(url: string) {
  "use cache";
  cacheLife("chain");
  return probeMcp(url);
}

/**
 * The signals scan reads every block in a window before each listing, which takes longer than a
 * page should wait when nothing is kept yet. One run at a time is kept in memory for a few minutes;
 * a page waits a bounded time for it and otherwise says it is still being read, while the run goes on.
 */
const SIGNALS_TTL_MS = 5 * 60_000;
const SIGNALS_WAIT_MS = 15_000;
let signalsRun: { started: number; done: number | null; result: Promise<Result<Signals>> } | null = null;

function signalsNow(): Promise<Result<Signals>> {
  const now = Date.now();
  if (!signalsRun || (signalsRun.done !== null && now - signalsRun.done > SIGNALS_TTL_MS)) {
    const run: NonNullable<typeof signalsRun> = { started: now, done: null, result: Promise.resolve({ ok: false, error: "not started" }) };
    run.result = attempt(async () => readSignals(await tree())).then((r) => {
      run.done = Date.now();
      // A failure is not kept: the next page starts a new run.
      if (!r.ok && signalsRun === run) signalsRun = null;
      return r;
    });
    signalsRun = run;
  }
  const run = signalsRun;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<Result<Signals>>((done) => {
    timer = setTimeout(
      () => done({ ok: false, error: `still being read (started ${Math.round((Date.now() - run.started) / 1000)} s ago; it reads ${SIGNAL_LOOKBACK} blocks before each listing). Reload in a minute.` }),
      SIGNALS_WAIT_MS,
    );
  });
  return Promise.race([run.result, waited]).finally(() => clearTimeout(timer));
}

export const liveMarket = (provider: Address) => attempt(() => cachedMarket(provider));
export const liveWhy = (provider: Address, epoch: bigint) => attempt(() => cachedWhy(provider, epoch));
export const liveMcp = (url: string) => attempt(() => cachedMcp(url));
/** A finished run is also cached like any chain read; a run still going is never cached. */
async function cachedSignals() {
  "use cache";
  cacheLife("chain");
  const result = await signalsNow();
  if (!result.ok) throw new Unavailable(result.error);
  return result.value;
}

export const liveSignals = () => attempt(cachedSignals);

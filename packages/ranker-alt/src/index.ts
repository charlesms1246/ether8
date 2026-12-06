// @ether8/ranker-alt: a second ranker over the same public data as OrganicRanker (W7, O5). It shows
// that the ranking layer can be replaced: nothing here is privileged, it reads logs and views of
// contracts that anyone can read, and it needs no key and no contract change.
//
// INDEX_FORMAT
//
// What the public inputs are, and where they are. Every address below is found from one: the
// OrganicRanker (`ORGANIC_RANKER_ADDRESS`), whose `SCORES()` and `PROVIDERS()` are the score book
// and the provider book. An epoch is `block.timestamp / EPOCH_SECONDS` (300 s on the live tree).
//
//  1. Probe results: ScoreBook.
//       event Revealed(uint64 indexed epoch, address indexed provider, address indexed prober,
//                      uint32 latencyP50, uint16 availabilityBps, bool schemaOk)
//         one per prober and provider and epoch, opened from a commit made earlier in the epoch;
//       event Scored(uint64 indexed epoch, address indexed provider, uint16 score, uint256 reveals)
//         the median of the reveals, written when `close(epoch)` runs: availabilityBps *
//         LATENCY_REF / (LATENCY_REF + median latency), or 0 if most probers saw a malformed answer.
//         It is not written, and the provider is unscored for that epoch, when fewer than
//         MIN_REVEALS probers revealed or no majority of the reveals agree with the median;
//       FLOOR(): the lowest score a provider is ranked with.
//  2. Who is ranked: ProviderBook, replayed in order.
//       Joined(provider, intent hash) appends the provider to the intent's members, unless it is
//       there; Claimed drops what a provider was only Listed in; Delisted drops all of its intents;
//       Listed only sets its status. Removing a member keeps the order of the others, and the order
//       breaks ties. clusterOf(account) is the provider's cluster (0 for none): clusters only ever
//       merge, so it is read at the end of the range, and a merge after an epoch can change that
//       epoch's answer. The recorded epochs in test/fixtures have none.
//  3. What OrganicRanker said: its Published(bytes32 indexed intent, uint64 indexed epoch,
//     address[] providers, uint32[] weights), where `intent` is keccak256 of the intent label
//     (`swap-eth-usd`); the label is known from the hook's PoolCreated(intent, name, ...).
//  4. The search index: IndexRoot.RootCommitted(uint64 indexed epoch, bytes32 root, uint64 count,
//     string uri). `uri` is the index's root.json; `entries.jsonl` beside it holds every entry
//     (`{ key, leaf, endpoint, intent, status: "listed" | "live", ... }`, one per line). A leaf is
//     keccak256(keccak256(abi.encode(intent, endpoint, status, entryHash))), with status 0 for
//     listed and 1 for live and entryHash the keccak256 of the entry's canonical JSON without its
//     status; the tree sorts leaves by key, hashes sorted pairs, and an odd node moves up unchanged
//     (`packages/indexer/src/merkle.ts`). The commits are read here as the index's history; the
//     entries are not needed to rank providers, which are ranked on probes.
//
// How to recompute OrganicRanker's own answer for epoch E of an intent (`reproduceOrganic`):
//   members  = the intent's members from ProviderBook events up to the Published event;
//   score(p) = Scored(E - 1, p), unscored if there is none;
//   power(p) = score(p) ** SHARPNESS if scored and score(p) >= FLOOR, else 0;
//   a cluster keeps its highest power (the earlier member on a tie) and the others get 0;
//   total = sum of power; share(p) = 10000 * power(p) / total, rounded down;
//   the member with the highest power (the earliest on a tie) gets the remainder;
//   drop shares of 0 and order by share, largest first, the earlier member first among equals.
// The result is exactly the providers and weights of Published(intent, E): the tests do this for
// the epochs recorded from Sepolia, and `test/live.test.ts` for every epoch on the live chain.
//
// What is different here: `latencyFirst` ranks the same members on the same probes by median
// latency alone, among those with median availability of at least 90% and a well-formed answer.
// It takes the median of every `Revealed` report of the epoch. ScoreBook first sets aside the
// reports that stray from the median (and slashes their probers), and writes no score at all
// without a majority, so the two can disagree about a provider whose probes were split. Whether
// one ranking predicts anything better than the other is not shown here: on the live tree their
// tops agree in every epoch.
export { type Comparison, type Options, compare } from "./compare.ts";
export {
  type Contracts,
  type Inputs,
  type Membership,
  type Published,
  type Revealed,
  type RootCommit,
  type Scored,
  fromJson,
  intentKey,
  readInputs,
  toJson,
  toPlainJson,
  window,
} from "./inputs.ts";
export { AVAILABILITY_FLOOR_BPS, type Latency, type LatencyRanking, latencyFirst, median } from "./latency.ts";
export { Members, type Reproduced, type Weighted, power, reproduceOrganic, split } from "./organic.ts";

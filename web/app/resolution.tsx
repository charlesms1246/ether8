// The answer to a search: one card with the resolved name, its holder, status and family, a
// one-line reason, and the full resolution path behind Details. The resolution itself is
// lib/search.ts; nothing here decides anything the SDK or the resolver does not.
import { DICTIONARY, parseName } from "@ether8/names";
import Link from "next/link";
import type { ReactNode } from "react";
import { liveCanonicalSearch, liveProviders, searchOnce } from "@/lib/live";
import type { Provider } from "@/lib/providers";
import { validateQuery } from "@/lib/query";
import type { Search } from "@/lib/search";
import { BoardTarget } from "./board-target";
import { IntentResults } from "./intent-results";
import { Addr, Badge, KV, NameLink, Section, Unavailable, Weights, time, TableWrap } from "./ui";

/** SearchResolver index entry statuses (SearchResolver.sol: listed 0 < live 1 < routable 2). */
const ENTRY_STATUS = ["listed", "live", "routable"];

const REASONS: Record<string, string> = {
  invalid_name: "not a valid name of one or two labels under the root",
  untrusted_root: "not under the trusted root",
  disallowed_characters: "uses characters outside a-z, 0-9 and hyphen",
  unknown_intent: "the intent label reads as no intent in the dictionary",
  ambiguous_intent: "the intent label reads as more than one intent",
};

const ROOT_SUFFIX = `.${DICTIONARY.root}`;
const stripRoot = (name: string) => (name.endsWith(ROOT_SUFFIX) ? name.slice(0, -ROOT_SUFFIX.length) : name);

/** A name in mono, with the root suffix quietened. */
function NameText({ name }: { name: string }) {
  const short = stripRoot(name);
  return (
    <span className="name">
      {short}
      {short !== name ? <span className="root">{ROOT_SUFFIX}</span> : null}
    </span>
  );
}

/**
 * The canonical name with what differs from the typed one marked: labels are aligned from the
 * right (the root), and within a label only the changed middle is marked.
 */
function Corrected({ typed, canonical }: { typed: string; canonical: string }) {
  const t = stripRoot(typed).split(".");
  const c = stripRoot(canonical).split(".");
  const offset = c.length - t.length;
  const parts: ReactNode[] = c.map((label, i) => {
    const was = t[i - offset];
    if (was === label) return label;
    if (was === undefined) return <mark key={i}>{label}</mark>;
    let pre = 0;
    while (pre < label.length && pre < was.length && label[pre] === was[pre]) pre++;
    let post = 0;
    while (post < label.length - pre && post < was.length - pre && label[label.length - 1 - post] === was[was.length - 1 - post]) post++;
    const mid = label.slice(pre, label.length - post);
    if (!mid) return <mark key={i}>{label}</mark>;
    return (
      <span key={i}>
        {label.slice(0, pre)}
        <mark>{mid}</mark>
        {label.slice(label.length - post)}
      </span>
    );
  });
  return (
    <span className="name">
      {parts.flatMap((part, i) => (i === 0 ? [part] : [".", part]))}
    </span>
  );
}

function Card({ title, before, children }: { title: ReactNode; before?: ReactNode; children: ReactNode }) {
  return (
    <article className="answer" aria-labelledby="answer-name">
      {before}
      <h2 id="answer-name" className="answer-name">
        {title}
      </h2>
      {children}
    </article>
  );
}

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const FAMILY = { organic: <Badge tone="neutral">Organic</Badge>, sponsored: <Badge tone="warn">Sponsored</Badge> };

/** Resolves what was typed and shows the answer card. */
export async function Answer({ query }: { query: string }) {
  // Validated before anything reads the chain; an invalid name costs no RPC or gateway call.
  const valid = validateQuery(query);
  const typed = query.slice(0, 300);
  if (!valid.ok) {
    return (
      <Card title={<span className="name">{typed}</span>}>
        <p role="alert" className="answer-plain">
          Not a name that can be resolved. {valid.message}
        </p>
      </Card>
    );
  }
  const [result, providers] = await Promise.all([
    valid.canonical ? liveCanonicalSearch(valid.name) : searchOnce(query, valid.name),
    liveProviders(),
  ]);
  if (!result.ok) {
    return (
      <Card title={<NameText name={valid.name} />}>
        <div className="answer-plain">
          <Unavailable what="Resolution" reason={result.error} />
        </div>
      </Card>
    );
  }
  const s = result.value;
  const labels = new Map<string, string>();
  if (providers.ok) for (const p of providers.value.providers) if (p.label) labels.set(p.address, p.label);
  const provider = providers.ok ? (providers.value.providers.find((p) => p.name === s.name) ?? null) : null;

  // The name an agent acts on: the dictionary's reading, else the gateway's corrected name.
  const canonical = s.sdk?.name ?? null;
  const parsed = canonical ? parseName(canonical) : null;
  const family = parsed?.match ? parsed.family : null;
  const verdict = s.sdk;
  const live = verdict?.ok && verdict.answer.state === "live" ? verdict.answer : null;

  let body: ReactNode;
  if (canonical && verdict) {
    body = (
      <>
        <p className="answer-badges">
          {!verdict.ok ? (
            <Badge tone="neutral">status unavailable</Badge>
          ) : live ? (
            <Badge tone="good">Live</Badge>
          ) : (
            <Badge tone={verdict.answer.state === "refused" ? "bad" : "neutral"}>
              {cap(verdict.answer.state.replace(/_/g, " "))}
              {"reason" in verdict.answer && verdict.answer.reason ? `: ${String(verdict.answer.reason).replace(/_/g, " ")}` : ""}
            </Badge>
          )}
          {family ? FAMILY[family] : null}
        </p>
        {!verdict.ok ? (
          <div className="answer-plain">
            <Unavailable what="SDK verdict" reason={verdict.error} />
          </div>
        ) : live ? (
          <>
            <BoardTarget holder={live.holder} label={labels.get(live.holder) ?? null} />
            <dl className="answer-facts">
              <div>
                <dt>Holder</dt>
                <dd>
                  <Addr address={live.holder} label={labels.get(live.holder)} />
                </dd>
              </div>
              <div>
                <dt>Why</dt>
                <dd>
                  {live.family === "sponsored" ? "Sponsored: routing sold in the Uniswap auction" : "Ranked on probe-verified reliability alone"}, epoch {live.epoch.toString()}{" "}
                  (<span className="nowrap">{live.rankingRule}</span>).{" "}
                  <span className="muted">Resolve again from {time(live.validUntil)}.</span>
                </dd>
              </div>
            </dl>
          </>
        ) : (
          <p className="answer-plain muted">Not live, so an agent must not pay on this name. Details shows why.</p>
        )}
      </>
    );
  } else if (provider) {
    body = (
      <>
        <p className="answer-badges">
          <Badge tone="neutral">Provider</Badge>
        </p>
        <dl className="answer-facts">
          <div>
            <dt>Address</dt>
            <dd>
              <Addr address={provider.address} label={provider.label} />
            </dd>
          </div>
          <div>
            <dt>Why</dt>
            <dd>A provider&rsquo;s own name, not a title: it is not ranked or sold.</dd>
          </div>
        </dl>
      </>
    );
  } else {
    body = (
      <>
        <p className="answer-badges">
          <Badge tone="neutral">No match</Badge>
        </p>
        {s.gateway.state === "offline" ? (
          <div className="answer-plain">
            <Unavailable what="Search gateway" reason={s.gateway.reason} />
          </div>
        ) : s.gateway.state === "answered" && s.gateway.answer?.canonical === "" ? (
          <p className="answer-plain">The search gateway found no name for this query, so the resolver serves the default record: no address.</p>
        ) : (
          <p className="answer-plain">
            {s.reading.match ? "No record answers this name." : `No reading: ${REASONS[s.reading.reason] ?? s.reading.reason}.`}
          </p>
        )}
      </>
    );
  }

  const readAs = canonical && canonical !== s.name;
  return (
    <>
      <Card
        before={
          readAs ? (
            <p className="read-as">
              Read as <Corrected typed={s.name} canonical={canonical} />
              <span className="sr-only"> (the corrected part is marked)</span>
            </p>
          ) : null
        }
        title={<NameText name={canonical ?? s.name} />}
      >
        {body}
        <div className={live ? "answer-actions" : "answer-actions no-use"}>
          {live ? (
            <Link className="button" href={`/connect?intent=${encodeURIComponent(live.intent)}`}>
              Use this
            </Link>
          ) : null}
          <details className="more">
            <summary className="button-quiet">Details</summary>
            <div className="path">
              <Detail s={s} typed={typed} labels={labels} provider={provider} />
            </div>
          </details>
        </div>
      </Card>
      {canonical && parsed?.match ? (
        <IntentResults
          intent={parsed.intent}
          mainName={canonical}
          routed={live ? live.providers : null}
          labels={labels}
          providers={providers.ok ? providers.value.providers : null}
        />
      ) : null}
    </>
  );
}

function Detail({ s, typed, labels, provider }: { s: Search; typed: string; labels: Map<string, string>; provider: Provider | null }) {
  const r = s.records;
  const shownText = r ? Object.entries(r.text).filter(([, v]) => v !== null) : [];
  const shownData = r ? Object.entries(r.data).filter(([k, v]) => v !== null && k !== "weights") : [];
  return (
    <>
      <Section level={3} id="lookup" title="Lookup">
        <KV
          items={[
            ["Typed", <span key="t" className="mono">{typed}</span>],
            [
              "Reading",
              s.reading.match ? (
                <span key="r">
                  <NameLink name={s.reading.name} /> <Badge tone="neutral">{s.reading.family}</Badge>
                  {s.reading.name !== s.name ? (
                    <span className="muted small"> (the canonical form of the typed name; a missing or unknown qualifier reads as the default organic one)</span>
                  ) : null}
                </span>
              ) : s.gateway.state === "answered" && s.gateway.answer?.canonical ? (
                // The exact parse failed but the gateway's bounded spelling correction found a name.
                <span key="r">
                  <NameLink name={s.gateway.answer.canonical} /> <Badge tone="neutral">spelling corrected by the gateway</Badge>
                </span>
              ) : provider ? (
                <span key="r">
                  <Badge tone="neutral">provider name</Badge> a provider&rsquo;s own name, not a title
                </span>
              ) : (
                <span key="r">
                  <Badge tone="neutral">no match</Badge> {REASONS[s.reading.reason] ?? s.reading.reason}
                </span>
              ),
            ],
            ["Resolver", s.resolver ? <Addr key="res" address={s.resolver} /> : <span key="res" className="muted">{s.resolverError}</span>],
            [
              "Answered",
              s.path === "onchain" ? (
                <Badge key="p" tone="good">on chain</Badge>
              ) : s.path === "gateway" ? (
                <Badge key="p" tone="neutral">through the search gateway (CCIP-Read)</Badge>
              ) : (
                <Badge key="p" tone="neutral">unknown</Badge>
              ),
            ],
            ["Read at block", s.block.toString()],
          ]}
        />
      </Section>

      <Section level={3} id="records" title="Records" intro="What the name's resolver, found through the ENS Universal Resolver, returns for this name, with CCIP-Read followed: the gateway's signed answer goes to the resolver's callback, which checks it.">
        {!r ? (
          <Unavailable what="Records" reason={s.recordsError ?? "no answer"} />
        ) : (
          <>
            <p className="small">
              Answered by <Addr address={r.resolver} />. A name with no record of its own gets the default record: unresolved, with no address.
            </p>
            {r.text.canonical && r.text.canonical !== s.name ? (
              <p role="status" className="notice">
                Canonical name: <NameLink name={r.text.canonical} />. Re-resolve it before acting on this answer.
              </p>
            ) : null}
            <TableWrap label="Records">
              <table>
                <caption>Records</caption>
                <thead>
                  <tr>
                    <th scope="col">Key</th>
                    <th scope="col">Value</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">addr</th>
                    <td>
                      <Addr address={r.addr} label={r.addr ? labels.get(r.addr) : null} />
                    </td>
                  </tr>
                  {shownText.map(([k, v]) => (
                    <tr key={k}>
                      <th scope="row" className="mono">
                        text {k}
                      </th>
                      <td className="mono break">{v}</td>
                    </tr>
                  ))}
                  {s.weights ? (
                    <tr>
                      <th scope="row" className="mono">
                        data weights
                      </th>
                      <td>
                        <Weights weights={s.weights} labels={labels} />
                      </td>
                    </tr>
                  ) : null}
                  {provider?.agent ? (
                    <tr>
                      <th scope="row" className="mono break">
                        text {provider.agent.key}
                      </th>
                      <td>
                        {provider.agent.ensError ? (
                          <span className="muted">unavailable: {provider.agent.ensError}</span>
                        ) : (
                          <span className="mono">{provider.agent.ensRecord ?? "unset"}</span>
                        )}
                        <div className="muted small">
                          ENSIP-25: ERC-8004 agent #{provider.agent.agentId.toString()}, ownerOf{" "}
                          {provider.agent.owner === null
                            ? "unavailable"
                            : provider.agent.ownerIsProvider
                              ? "is this provider"
                              : "is not this provider"}
                        </div>
                      </td>
                    </tr>
                  ) : provider?.agentNote ? (
                    <tr>
                      <th scope="row" className="mono">
                        text agent-registration[…]
                      </th>
                      <td className="muted">{provider.agentNote}</td>
                    </tr>
                  ) : null}
                  {shownData.map(([k, v]) => (
                    <tr key={k}>
                      <th scope="row" className="mono">
                        data {k}
                      </th>
                      <td className="mono break">
                        {v}
                        {k === "validUntil" && v ? <div className="muted small">{time(BigInt(v))}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          </>
        )}
      </Section>

      <Section
        level={3}
        id="gateway"
        title="Gateway answer and proof"
        intro="A name with no record of its own is sent by the SearchResolver to the search gateway. Its signed answer maps the query to a canonical name and carries a Merkle proof that the intent is live in the committed index; the resolver checks both before answering."
      >
        {s.gateway.state === "not_asked" ? (
          <p role="status" className="notice">
            <Badge tone="neutral">no gateway lookup</Badge> {s.gateway.reason}.
          </p>
        ) : s.gateway.state === "offline" ? (
          <>
            <p role="status" className="unavailable">
              <strong>Gateway offline.</strong> {s.gateway.reason}
            </p>
            {s.gateway.sender ? (
              <p className="small">
                Asked by <Addr address={s.gateway.sender} /> at {s.gateway.urls.join(", ")}
              </p>
            ) : null}
          </>
        ) : s.gateway.answer === null ? (
          <Unavailable what="Gateway answer" reason="the gateway's answer is not a Match" />
        ) : s.gateway.answer.canonical === "" ? (
          <p role="status">The gateway answered &ldquo;no match&rdquo;: the resolver serves the default record.</p>
        ) : (
          <KV
            items={[
              ["Canonical", <NameLink key="c" name={s.gateway.answer.canonical} />],
              ["Intent", s.gateway.answer.intent],
              ["Endpoint", <span key="e" className="mono break">{s.gateway.answer.endpoint}</span>],
              ["Index epoch", s.gateway.answer.epoch.toString()],
              [
                "Entry status",
                `${ENTRY_STATUS[s.gateway.answer.status] ?? "unknown"} (${s.gateway.answer.status})`,
              ],
              ["Entry hash", <span key="h" className="mono break">{s.gateway.answer.entryHash}</span>],
              ["Dictionary", <span key="d" className="mono break">{s.gateway.answer.dictionary}</span>],
              ["Expires", time(s.gateway.answer.expires)],
              ["Signature", <span key="s" className="mono break">{s.gateway.answer.signature}</span>],
              [
                `Merkle proof (${s.gateway.answer.proof.length})`,
                <pre key="p" className="proof">
                  {s.gateway.answer.proof.join("\n")}
                </pre>,
              ],
            ]}
          />
        )}
      </Section>

      <Section level={3} id="verdict" title="Agent verdict" intro="What the Ether8 SDK decides for the canonical reading (or, for a misspelling, the gateway's canonical name), with CCIP-Read off: only a live, unexpired record under the trusted root may be paid on.">
        {!s.sdk ? (
          <p className="muted">Neither the dictionary nor the gateway gives a canonical name, so the SDK resolves nothing.</p>
        ) : !s.sdk.ok ? (
          <Unavailable what="SDK verdict" reason={s.sdk.error} />
        ) : s.sdk.answer.state === "live" ? (
          <KV
            items={[
              ["Resolved", <NameLink key="n" name={s.sdk.name} />],
              ["State", <Badge key="s" tone="good">live</Badge>],
              ["Holder", <Addr key="h" address={s.sdk.answer.holder} label={labels.get(s.sdk.answer.holder)} />],
              ["Providers", <Weights key="w" weights={s.sdk.answer.providers} labels={labels} />],
              ["Epoch", s.sdk.answer.epoch.toString()],
              ["Resolve again from", time(s.sdk.answer.validUntil)],
              ["Ranking rule", s.sdk.answer.rankingRule],
            ]}
          />
        ) : (
          <p role="status">
            <Badge tone={s.sdk.answer.state === "refused" ? "bad" : "neutral"}>{s.sdk.answer.state.replace(/_/g, " ")}</Badge>{" "}
            {"reason" in s.sdk.answer ? String(s.sdk.answer.reason).replace(/_/g, " ") : null}
          </p>
        )}
      </Section>
    </>
  );
}

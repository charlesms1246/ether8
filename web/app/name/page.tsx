import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { liveCanonicalSearch, liveProviders, searchOnce } from "@/lib/live";
import type { Provider } from "@/lib/providers";
import { validateQuery } from "@/lib/query";
import type { Search } from "@/lib/search";
import { SearchForm } from "../search-form";
import { Addr, Badge, KV, Loading, NameLink, Section, Unavailable, Weights, time, TableWrap } from "../ui";

export const metadata: Metadata = { title: "Ether8: resolve a name" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** A cold cache reads several contracts and log ranges; allow it time to finish. */
export const maxDuration = 30;

export default function NamePage({ searchParams }: Props) {
  return (
    <>
      <p className="small">
        <Link href="/">← All sections</Link>
      </p>
      <Suspense fallback={<Loading what="the name" />}>
        <Resolution searchParams={searchParams} />
      </Suspense>
    </>
  );
}

/** SearchResolver index entry statuses (SearchResolver.sol: listed 0 < live 1 < routable 2). */
const ENTRY_STATUS = ["listed", "live", "routable"];

const REASONS: Record<string, string> = {
  invalid_name: "not a valid name of one or two labels under the root",
  untrusted_root: "not under the trusted root",
  disallowed_characters: "uses characters outside a-z, 0-9 and hyphen",
  unknown_intent: "the intent label reads as no intent in the dictionary",
  ambiguous_intent: "the intent label reads as more than one intent",
};

async function Resolution({ searchParams }: Props) {
  const raw = (await searchParams).q;
  const query = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (!query) {
    return (
      <Section id="resolve" title="Resolve a name">
        <SearchForm />
      </Section>
    );
  }
  // Validated before anything reads the chain; an invalid name costs no RPC or gateway call.
  const valid = validateQuery(query);
  const shown = query.slice(0, 300);
  if (!valid.ok) {
    return (
      <>
        <Section id="resolve" title="Resolve a name">
          <SearchForm defaultValue={shown} />
        </Section>
        <Section id="answer" title="Not a name that can be resolved">
          <p role="alert" className="notice">
            {valid.message}
          </p>
        </Section>
      </>
    );
  }
  const [result, providers] = await Promise.all([
    valid.canonical ? liveCanonicalSearch(valid.name) : searchOnce(query, valid.name),
    liveProviders(),
  ]);
  const labels = new Map<string, string>();
  if (providers.ok) for (const p of providers.value.providers) if (p.label) labels.set(p.address, p.label);
  const provider = providers.ok && result.ok ? (providers.value.providers.find((p) => p.name === result.value.name) ?? null) : null;
  return (
    <>
      <Section id="resolve" title="Resolve a name">
        <SearchForm defaultValue={shown} />
      </Section>
      {!result.ok ? (
        <Section id="answer" title={valid.name}>
          <Unavailable what="Resolution" reason={result.error} />
        </Section>
      ) : (
        <Detail s={result.value} typed={shown} labels={labels} provider={provider} />
      )}
    </>
  );
}

function Detail({ s, typed, labels, provider }: { s: Search; typed: string; labels: Map<string, string>; provider: Provider | null }) {
  const r = s.records;
  const shownText = r ? Object.entries(r.text).filter(([, v]) => v !== null) : [];
  const shownData = r ? Object.entries(r.data).filter(([k, v]) => v !== null && k !== "weights") : [];
  return (
    <>
      <Section id="answer" title={s.name}>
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
                  <NameLink name={s.gateway.answer.canonical} /> <Badge tone="warn">spelling corrected by the gateway</Badge>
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
                <Badge key="p" tone="warn">through the search gateway (CCIP-Read)</Badge>
              ) : (
                <Badge key="p" tone="neutral">unknown</Badge>
              ),
            ],
            ["Read at block", s.block.toString()],
          ]}
        />
      </Section>

      <Section id="records" title="Records" intro="What the name's resolver, found through the ENS Universal Resolver, returns for this name, with CCIP-Read followed: the gateway's signed answer goes to the resolver's callback, which checks it.">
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

      <Section id="verdict" title="Agent verdict" intro="What the Ether8 SDK decides for the canonical reading (or, for a misspelling, the gateway's canonical name), with CCIP-Read off: only a live, unexpired record under the trusted root may be paid on.">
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

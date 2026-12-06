// The results under the answer card, like a web results page: the sponsored title of the same
// intent, the other ranked titles, and every provider the main answer routes to. Each title is its
// own live resolution by the SDK, on chain with search off (an exact canonical name needs no
// spelling correction); nothing here ranks, picks or guesses.
import { DICTIONARY } from "@ether8/names";
import type { ReactNode } from "react";
import Link from "next/link";
import type { Address } from "viem";
import type { Answer } from "@ether8/sdk";
import type { Result } from "@/lib/chain";
import { liveScores, liveTitleAnswers } from "@/lib/live";
import { type TitleRef, resultSections } from "@/lib/results";
import { Addr, Badge, NameLink, bps, time } from "./ui";

type Routed = { address: Address; weight: number }[];

const ROOT_SUFFIX = `.${DICTIONARY.root}`;
const short = (name: string) => (name.endsWith(ROOT_SUFFIX) ? name.slice(0, -ROOT_SUFFIX.length) : name);

function Row({ name, badges, children }: { name: string; badges: ReactNode; children: ReactNode }) {
  return (
    <li className="result-row">
      <NameLink name={name} label={short(name)} />
      <span className="result-what">{children}</span>
      <span className="result-badges">{badges}</span>
    </li>
  );
}

type Resolved = { title: TitleRef; result: Result<Answer> };

/** One title's row, from the SDK's verdict on it. A holder is shown only while the title is live. */
function TitleRow({ title, result, labels }: Resolved & { labels: Map<string, string> }) {
  const family =
    title.family === "sponsored" ? <Badge tone="warn">Sponsored</Badge> : <Badge tone="neutral">Organic</Badge>;
  if (!result.ok) {
    return (
      <Row name={title.name} badges={family}>
        <span className="muted">unavailable: {result.error}</span>
      </Row>
    );
  }
  const a = result.value;
  if (a.state === "live") {
    return (
      <Row
        name={title.name}
        badges={
          <>
            <Badge tone="good">Live</Badge>
            {family}
          </>
        }
      >
        <Addr address={a.holder} label={labels.get(a.holder)} />
      </Row>
    );
  }
  // The row says plainly there is no answer now; the badge says why. No holder is ever shown here.
  const none = title.family === "sponsored" ? "No sponsored answer this epoch" : "No holder this epoch";
  const why =
    a.state === "pending"
      ? "Pending"
      : a.state === "refused"
        ? a.reason === "expired"
          ? "Expired"
          : `Refused: ${a.reason.replace(/_/g, " ")}`
        : a.state === "unresolved"
          ? "No title"
          : a.reason.replace(/_/g, " ");
  return (
    <Row
      name={title.name}
      badges={
        <>
          <Badge tone={a.state === "refused" && a.reason !== "expired" ? "bad" : "neutral"}>{why}</Badge>
          {family}
        </>
      }
    >
      <span className="muted">{none}</span>
    </Row>
  );
}

/** Resolves the intent's other titles and lists them, then the main answer's routed providers. */
export async function IntentResults({
  intent,
  mainName,
  routed,
  labels,
  names,
}: {
  intent: string;
  mainName: string;
  /** The main answer's `weights`, only when it is live; null otherwise. */
  routed: Routed | null;
  labels: Map<string, string>;
  /** Address to `<label>.providers.<root>`, for the providers that claimed a name. */
  names: Map<string, string>;
}) {
  const sections = resultSections(intent, mainName, DICTIONARY);
  const titles = sections.flatMap((s) => ("titles" in s ? s.titles : []));
  const [resolved, scores] = await Promise.all([
    liveTitleAnswers(titles.map((t) => t.name)).then((results) => results.map((result, i) => ({ title: titles[i], result }))),
    routed?.length ? liveScores() : Promise.resolve(null),
  ]);
  const byName = new Map(resolved.map((r) => [r.title.name, r]));

  return (
    // On a desktop the search page does not scroll: this area scrolls on its own (globals.css), so
    // it is a labelled, focusable region for keyboard users.
    <div className="results" role="region" aria-label="More results" tabIndex={0}>
      {sections.map((section) => {
        if (section.kind === "sponsored") {
          return (
            <section key="sponsored" className="result-section" aria-labelledby="results-sponsored">
              <h2 id="results-sponsored">Sponsored</h2>
              <ul className="result-list">
                {section.titles.map((t) => (
                  <TitleRow key={t.name} {...byName.get(t.name)!} labels={labels} />
                ))}
              </ul>
            </section>
          );
        }
        if (section.kind === "ranked") {
          // A qualifier with no title on chain for this intent is named once, not given a row.
          const rows = section.titles.map((t) => byName.get(t.name)!);
          const empty = rows.filter(
            (r) => r.result.ok && r.result.value.state === "unresolved",
          );
          const shown = rows.filter((r) => !empty.includes(r));
          return (
            <section key="ranked" className="result-section" aria-labelledby="results-ranked">
              <h2 id="results-ranked">Also ranked</h2>
              {shown.length ? (
                <ul className="result-list">
                  {shown.map((r) => (
                    <TitleRow key={r.title.name} {...r} labels={labels} />
                  ))}
                </ul>
              ) : null}
              {empty.length ? (
                <p className="muted small result-note">
                  No title on record for this intent:{" "}
                  {empty.map((r, i) => (
                    <span key={r.title.qualifier}>
                      {i ? ", " : null}
                      <span className="mono">{r.title.qualifier}.</span>
                    </span>
                  ))}
                </p>
              ) : null}
            </section>
          );
        }
        return (
          <section key="providers" className="result-section" aria-labelledby="results-providers">
            <h2 id="results-providers">All providers</h2>
            {routed === null ? (
              <p className="muted small result-note">The answer above is not live, so it routes to no provider now.</p>
            ) : routed.length === 0 ? (
              <p className="muted small result-note">The answer above lists no routing weights.</p>
            ) : (
              <>
                <ul className="result-list">
                  {routed.map((w) => {
                    const name = names.get(w.address) ?? null;
                    const row = scores?.ok ? scores.value.rows.find((r) => r.provider === w.address) : null;
                    return (
                      <li key={w.address} className="result-row">
                        {name ? <NameLink name={name} label={short(name)} /> : <span className="muted">no provider name</span>}
                        <span className="result-what">
                          <Addr address={w.address} label={labels.get(w.address)} />
                          {labels.get(w.address) ? (
                            <>
                              {" "}
                              <Link className="small" href={`/providers/${labels.get(w.address)}`}>
                                console<span className="sr-only"> of {labels.get(w.address)}</span>
                              </Link>
                            </>
                          ) : null}
                          {row ? (
                            <span className="muted small">
                              {" "}
                              score {row.onChain === null ? "none" : `${row.onChain} / 10000`}
                            </span>
                          ) : null}
                        </span>
                        <span className="result-badges mono">{bps(w.weight)}</span>
                      </li>
                    );
                  })}
                </ul>
                <p className="muted small result-note">
                  Share of the answer&rsquo;s traffic (its <span className="mono">weights</span> record).
                  {scores?.ok
                    ? ` Probe score of epoch ${scores.value.lastClosed.toString()}, read at ${time(scores.value.timestamp)}.`
                    : scores
                      ? ` Probe scores unavailable: ${scores.error}.`
                      : null}
                </p>
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

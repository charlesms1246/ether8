import { liveScores } from "@/lib/live";
import { Addr, Badge, KV, Section, Unavailable, time, TableWrap } from "../ui";
import { providerLabels } from "./labels";

export async function ScoresSection() {
  const [result, labels] = await Promise.all([liveScores(), providerLabels()]);
  return (
    <Section
      id="scores"
      title="Scorebook"
      intro="Probers commit and reveal latency, availability and schema checks for each provider; closing an epoch writes one score per provider (Scored events). A provider needs a score at or above the floor to be eligible for a title, and also a claimed name and no probation."
    >
      {!result.ok ? (
        <Unavailable what="Scorebook" reason={result.error} />
      ) : (
        <>
          <KV
            items={[
              ["Current epoch", <span key="c" className="mono">{result.value.currentEpoch.toString()}</span>],
              ["Last closed epoch", <span key="l" className="mono">{result.value.lastClosed.toString()}</span>],
              ["Floor", <span key="f" className="mono">{result.value.floor} / 10000</span>],
              ["Epoch length", `${result.value.epochSeconds} s (commit window ${result.value.commitWindow} s, reveals end at ${result.value.revealEnd} s)`],
              ["Probers per provider", `${result.value.probersPerProvider}, at least ${result.value.minReveals} reveals`],
              ["Read at", time(result.value.timestamp)],
            ]}
          />
          <TableWrap label="Scores by provider and epoch">
            <table>
              <caption>
                Scores of the last {result.value.epochs.length} closed epochs{" "}
                <span className="muted">
                  (Scored events from blocks {result.value.scan.from.toString()}–{result.value.scan.to.toString()}, via {result.value.scan.source}; values below the
                  floor are marked)
                </span>
              </caption>
              <thead>
                <tr>
                  <th scope="col">Provider</th>
                  {result.value.epochs.map((e) => (
                    <th scope="col" key={e.toString()} className="num">
                      {e.toString()}
                    </th>
                  ))}
                  <th scope="col" className="num">
                    scoreOf (last closed)
                  </th>
                </tr>
              </thead>
              <tbody>
                {result.value.rows.map((row) => (
                  <tr key={row.provider}>
                    <th scope="row">
                      <Addr address={row.provider} label={labels.get(row.provider)} />
                    </th>
                    {result.value.epochs.map((e) => {
                      const s = row.scores[e.toString()];
                      if (!s) return <td key={e.toString()} className="num muted">–</td>;
                      const below = s.score < result.value.floor;
                      return (
                        <td key={e.toString()} className={`num mono ${below ? "below" : ""}`}>
                          {s.score}
                          {below ? <span className="small"> below floor</span> : null}
                          <span className="sr-only">, {s.reveals.toString()} reveals</span>
                        </td>
                      );
                    })}
                    <td className="num mono">
                      {row.onChain === null ? (
                        <span className="muted">unknown</span>
                      ) : (
                        <>
                          {row.onChain} {row.onChain >= result.value.floor ? <Badge tone="good">at or above floor</Badge> : <Badge tone="bad">below floor</Badge>}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        </>
      )}
    </Section>
  );
}

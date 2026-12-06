import { liveTitles } from "@/lib/live";
import { Addr, Badge, NameLink, Section, Unavailable, Weights, time, TableWrap } from "../ui";
import { providerLabels } from "./labels";

export async function TitlesSection() {
  const [result, labels] = await Promise.all([liveTitles(), providerLabels()]);
  return (
    <Section
      id="titles"
      title="Titles"
      intro="Each intent's titles, read through the Universal Resolver at one block. Organic titles (best., cheapest., second.) come from probe-verified scores alone; featured. is the sponsored title sold in the auction. The verdict is the client rule an agent applies before paying."
    >
      {!result.ok ? (
        <Unavailable what="Titles" reason={result.error} />
      ) : (
        <>
          <p className="muted">
            Read at block #{result.value.block.toString()} ({time(result.value.timestamp)}).
          </p>
          {result.value.intents.map((intent) => (
            <TableWrap key={intent.intent} label={`Titles of ${intent.intent}`}>
              <table>
                <caption>
                  <span className="mono">{intent.intent}</span> <span className="muted">(title registry <Addr address={intent.titleRegistry} />)</span>
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Status</th>
                    <th scope="col">Holder</th>
                    <th scope="col">Weights</th>
                    <th scope="col">Epoch, rule</th>
                    <th scope="col">Verdict</th>
                  </tr>
                </thead>
                <tbody>
                  {intent.titles.map((t) => (
                    <tr key={t.name}>
                      <th scope="row">
                        <NameLink name={t.name} />
                        <div className="muted small">
                          {t.family}
                          {t.reserved === null ? ", reservation unavailable" : t.reserved ? ", reserved" : ", not reserved"}
                        </div>
                      </th>
                      <td>{t.error ? <span className="muted">{t.error}</span> : <Badge tone={t.status === "live" ? "good" : "neutral"}>{t.status ?? "no record"}</Badge>}</td>
                      <td>
                        <Addr address={t.holder} label={t.holder ? labels.get(t.holder) : null} />
                        {t.claimed ? <div className="muted small">claimed: {t.claimed}</div> : null}
                      </td>
                      <td>{t.weights ? <Weights weights={t.weights} labels={labels} /> : <span className="muted">none</span>}</td>
                      <td>
                        <span className="mono">{t.epoch ?? "none"}</span>
                        <div className="muted small">{t.rankingRule ?? ""}</div>
                      </td>
                      <td>
                        {t.verdict.usable ? (
                          <>
                            <Badge tone="good">usable</Badge>
                            <div className="muted small">re-resolve at {time(t.verdict.until)}</div>
                          </>
                        ) : (
                          <Badge tone={t.status === "live" ? "bad" : "neutral"}>{t.verdict.reason.replace(/_/g, " ")}</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          ))}
        </>
      )}
    </Section>
  );
}

import Link from "next/link";
import { liveProviders } from "@/lib/live";
import { Addr, Amount, Badge, NameLink, Section, Unavailable, time } from "../ui";

export async function ProvidersSection() {
  const result = await liveProviders();
  return (
    <Section
      id="providers"
      title="Providers and verified accounts"
      intro="Each provider in the ProviderBook, with the records of its name: ENSIP-26 agent context and endpoints, the ENSIP-28 accounts it lists with a verdict on each consent proof (checked here by the same verifier the contracts mirror), and the ENSIP-25 link to its ERC-8004 registration."
    >
      {!result.ok ? (
        <Unavailable what="Providers" reason={result.error} />
      ) : result.value.providers.length === 0 ? (
        <p role="status">The ProviderBook lists no active provider.</p>
      ) : (
        <>
          <p className="muted">Names from {result.value.labelSource}.</p>
          <div className="cards">
            {result.value.providers.map((p) => (
              <article key={p.address} className="card" aria-labelledby={`p-${p.address}`}>
                <h3 id={`p-${p.address}`}>
                  {p.name ? <NameLink name={p.name} /> : <span className="muted">unnamed provider</span>}
                </h3>
                {p.label ? (
                  <p className="small">
                    <Link href={`/providers/${p.label}`}>Open the provider console<span className="sr-only"> of {p.label}</span></Link>
                  </p>
                ) : null}
                <p>
                  <Addr address={p.address} /> <Badge tone={p.status === "claimed" ? "good" : "neutral"}>{p.status}</Badge>{" "}
                  <span className="muted small">
                    joined epoch {p.joinedEpoch.toString()}, bond <Amount value={p.bond} decimals={18} unit="ETH" raw="wei" />{p.cluster !== null ? `, cluster ${p.cluster}` : ""}
                  </span>
                </p>
                <p className="small">Intents: {p.intents.length ? p.intents.join(", ") : "none"}</p>

                <h4>Records (ENSIP-26)</h4>
                {p.records ? (
                  <ul className="plain small">
                    <li>
                      addr: <Addr address={p.records.addr} />{" "}
                      {p.records.addr ? (
                        p.records.addr === p.address ? <Badge tone="good">matches</Badge> : <Badge tone="bad">differs</Badge>
                      ) : null}
                    </li>
                    {p.records.context ? <li>agent-context: {p.records.context}</li> : null}
                    {p.records.endpoints.map((e) => (
                      <li key={e.key}>
                        {e.key}: <span className="mono break">{e.value}</span>
                      </li>
                    ))}
                    {p.records.parent ? <li>parent: {p.records.parent}</li> : null}
                    {p.records.paymentPreference ? (
                      <li>
                        payment-preference: <span className="mono break">{p.records.paymentPreference}</span>
                      </li>
                    ) : null}
                  </ul>
                ) : (
                  <p className="muted small">{p.recordsError}</p>
                )}

                <h4>Accounts (ENSIP-28)</h4>
                {p.accounts.length ? (
                  <ul className="plain small">
                    {p.accounts.map((a) => (
                      <li key={a.account}>
                        <Addr address={a.account} />{" "}
                        {a.verified ? <Badge tone="good">verified</Badge> : <Badge tone="bad">{a.reason?.replace(/_/g, " ")}</Badge>}
                        {a.expiresAt !== null ? <span className="muted"> consent until {time(a.expiresAt)}</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted small">{p.accountsError}</p>
                )}

                <h4>Registration (ENSIP-25)</h4>
                {p.agent ? (
                  <ul className="plain small">
                    <li>
                      ERC-8004 agent #{p.agent.agentId.toString()} in <Addr address={p.agent.registry} />, ownerOf{" "}
                      {p.agent.owner === null ? (
                        <Badge tone="neutral">unavailable</Badge>
                      ) : (
                        <>
                          <Addr address={p.agent.owner} />{" "}
                          {p.agent.ownerIsProvider ? <Badge tone="good">is this provider</Badge> : <Badge tone="bad">not this provider</Badge>}
                        </>
                      )}
                    </li>
                    <li>
                      name → registration: <span className="mono break">{p.agent.key}</span> ={" "}
                      {p.agent.ensError ? (
                        <Badge tone="neutral">unavailable: {p.agent.ensError}</Badge>
                      ) : p.agent.ensRecord ? (
                        <Badge tone="good">{p.agent.ensRecord}</Badge>
                      ) : (
                        <Badge tone="bad">unset</Badge>
                      )}
                    </li>
                    <li>
                      registration → name:{" "}
                      {p.agent.namesEns === null ? (
                        <Badge tone="neutral">unreadable</Badge>
                      ) : p.agent.namesEns ? (
                        <Badge tone="good">lists this name</Badge>
                      ) : (
                        <Badge tone="bad">does not list this name</Badge>
                      )}
                    </li>
                  </ul>
                ) : (
                  <p className="muted small">{p.agentNote}</p>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}

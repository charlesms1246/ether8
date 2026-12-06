import { liveTree } from "@/lib/live";
import { Addr, Badge, KV, Section, Unavailable } from "../ui";

export async function TreeSection() {
  const tree = await liveTree();
  return (
    <Section
      id="tree"
      title="Contracts, discovered from the name"
      intro="Only entry points are configured: the RPC, the Universal Resolver, the RouteHook and the ERC-8004 registry (each checked against the tree where it can be). Everything else is found from the name: the Universal Resolver's root registry leads to the root name, its registry and resolver; the titles (or, before any award, the title registries' role grants) lead to the awarder, the ranker, the scorebook and the provider book. Each link is checked in both directions."
    >
      {!tree.ok ? (
        <Unavailable what="Tree discovery" reason={tree.error} />
      ) : (
        <KV
          items={[
            ["Root name", <span key="n" className="mono">{tree.value.rootName}</span>],
            ["Universal Resolver", <Addr key="ur" address={tree.value.universalResolver} />],
            ["ENS root registry → eth", <Addr key="eth" address={tree.value.ethRegistry} />],
            ["Root registry", <Addr key="rr" address={tree.value.rootRegistry} />],
            [
              "Root resolver",
              <span key="res">
                <Addr address={tree.value.rootResolver} />{" "}
                {tree.value.search ? <Badge tone="good">SearchResolver</Badge> : <Badge tone="neutral">title resolver, no search gateway</Badge>}
              </span>,
            ],
            [
              "Dictionary",
              tree.value.search ? (
                <span key="dict">
                  {tree.value.search.matches ? (
                    <Badge tone="good">bundled copy matches the hash pinned on chain</Badge>
                  ) : (
                    <Badge tone="bad">mismatch: the bundled dictionary is not the one pinned on chain</Badge>
                  )}
                  <div className="mono small break">on chain {tree.value.search.dictionary}</div>
                  {tree.value.search.matches ? null : <div className="mono small break">bundled {tree.value.search.bundled}</div>}
                </span>
              ) : (
                <span key="dict" className="muted">
                  unavailable: no SearchResolver pins a dictionary hash
                </span>
              ),
            ],
            ["Title resolver", <Addr key="tr" address={tree.value.titleResolver} />],
            ["Provider registry", <Addr key="pr" address={tree.value.providerRegistry} />],
            ["Alias manager", <Addr key="am" address={tree.value.aliases} />],
            ["TitleAwarder", <Addr key="aw" address={tree.value.awarder} />],
            ["OrganicRanker", <Addr key="rk" address={tree.value.ranker} />],
            ["ScoreBook", <Addr key="sb" address={tree.value.scoreBook} />],
            ["ProviderBook", <Addr key="pb" address={tree.value.providerBook} />],
            [
              "RouteHook",
              tree.value.routeHook ? (
                <span key="rh">
                  <Addr address={tree.value.routeHook} /> <Badge tone="good">RANKER() matches</Badge>
                </span>
              ) : (
                <span key="rh" className="muted">{tree.value.routeHookNote}</span>
              ),
            ],
            [
              "Intents",
              <span key="in">
                {tree.value.intents.map((i) => i.intent).join(", ")} <span className="muted">(from {tree.value.intentSource})</span>
              </span>,
            ],
          ]}
        />
      )}
    </Section>
  );
}

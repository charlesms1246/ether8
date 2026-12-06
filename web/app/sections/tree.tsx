import { liveTree } from "@/lib/live";
import { Addr, Badge, KV, Section, Unavailable } from "../ui";

export async function TreeSection() {
  const tree = await liveTree();
  return (
    <Section
      id="tree"
      title="Contracts, discovered from the name"
      intro="Nothing below is configured by address. The Universal Resolver's root registry leads to the root name, its registry and resolver; the titles (or, before any award, the title registries' role grants) lead to the awarder, the ranker, the scorebook and the provider book. Each link is checked in both directions."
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

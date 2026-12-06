import Link from "next/link";
import { Suspense } from "react";
import { Answer } from "./resolution";
import { ScopeProvider } from "./scope-context";
import { QuickCardsLoading, ScopeLoader } from "./scope-loader";
import { SearchForm } from "./search-form";
import { Loading } from "./ui";

/** A cold cache reads several contracts and log ranges; allow it time to finish. */
export const maxDuration = 30;

export default function SearchPage({ searchParams }: PageProps<"/">) {
  return (
    <ScopeProvider>
      <div className="page page-narrow search-page">
        <Suspense fallback={<Empty />}>
          <WithQuery searchParams={searchParams} />
        </Suspense>
      </div>
    </ScopeProvider>
  );
}

function Hero({ query }: { query: string }) {
  return (
    <div className={query ? "search-hero has-answer" : "search-hero"}>
      <h1 className="sr-only">Ether8 search</h1>
      <SearchForm defaultValue={query || undefined} key={query} />
    </div>
  );
}

function ConnectAgent() {
  return (
    <p className="connect-agent">
      <Link href="/connect" className="pill-button wide">
        Connect to agent
      </Link>
    </p>
  );
}

function Empty() {
  return (
    <>
      <Hero query="" />
      <QuickCardsLoading />
      <ConnectAgent />
    </>
  );
}

async function WithQuery({ searchParams }: Pick<PageProps<"/">, "searchParams">) {
  const raw = (await searchParams).q;
  const query = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  return (
    <>
      <Hero query={query} />
      <div aria-live="polite">
        {query ? (
          <Suspense key={query} fallback={<Loading what={query.slice(0, 80)} />}>
            <Answer query={query} />
          </Suspense>
        ) : null}
      </div>
      {/* The chain selector and Ask read the scope on every page; the cards only show before a search. */}
      <Suspense fallback={query ? null : <QuickCardsLoading />}>
        <ScopeLoader cards={!query} />
      </Suspense>
      <ConnectAgent />
    </>
  );
}

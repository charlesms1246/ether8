import Link from "next/link";
import { Suspense } from "react";
import { Answer } from "./resolution";
import { ScopeProvider } from "./scope-context";
import { QuickCardsLoading, ScopeLoader } from "./scope-loader";
import { SearchForm } from "./search-form";

/** A cold cache reads several contracts and log ranges; allow it time to finish. */
export const maxDuration = 30;

// The answer is rendered in the document itself, not streamed behind a Suspense boundary: a
// streamed boundary is revealed only by Next's inline script, so without JavaScript the card would
// stay hidden. The route therefore blocks until the answer is read; on a client navigation the
// search form shows its own pending state meanwhile (search-form.tsx).
export const instant = false;

export default function SearchPage({ searchParams }: PageProps<"/">) {
  return (
    <ScopeProvider>
      <div className="page page-narrow search-page">
        <WithQuery searchParams={searchParams} />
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

async function WithQuery({ searchParams }: Pick<PageProps<"/">, "searchParams">) {
  const raw = (await searchParams).q;
  const query = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  return (
    <>
      <Hero query={query} />
      <div aria-live="polite" className="answer-area">
        {query ? <Answer query={query} /> : null}
      </div>
      {/* The chain selector and Ask read the scope on every page; the cards only show before a search. */}
      <Suspense fallback={query ? null : <QuickCardsLoading />}>
        <ScopeLoader cards={!query} />
      </Suspense>
      <ConnectAgent />
    </>
  );
}

import { Suspense } from "react";
import { Answer } from "./resolution";
import { SearchForm } from "./search-form";
import { Loading } from "./ui";

/** A cold cache reads several contracts and log ranges; allow it time to finish. */
export const maxDuration = 30;

export default function SearchPage({ searchParams }: PageProps<"/">) {
  return (
    <div className="page page-narrow">
      <Suspense fallback={<Hero query="" />}>
        <WithQuery searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

function Hero({ query }: { query: string }) {
  return (
    <div className={query ? "search-hero has-answer" : "search-hero"}>
      <h1 className={query ? "sr-only" : "wordmark"}>Ether8</h1>
      <SearchForm defaultValue={query || undefined} key={query} />
    </div>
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
    </>
  );
}

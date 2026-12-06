"use client"; // Error boundaries must be Client Components.

import Link from "next/link";
import { useEffect, useRef } from "react";

// Shows no error text: in production a server error only carries a digest, which is enough to
// match the server log and reveals nothing.
export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const digest = error instanceof Error && "digest" in error ? String((error as Error & { digest?: string }).digest ?? "") : "";
  return (
    <section className="page page-narrow page-head" role="alert" aria-labelledby="error-title">
      <h1 id="error-title" ref={heading} tabIndex={-1}>
        This part of the page could not be shown
      </h1>
      <p>Reading the chain failed in a way the page did not expect. No data is shown in its place.</p>
      {digest ? <p className="muted small">Reference: <span className="mono">{digest}</span></p> : null}
      <p>
        <button type="button" className="button" onClick={() => retry()}>
          Try again
        </button>{" "}
        <Link href="/">Back to search</Link>
      </p>
    </section>
  );
}

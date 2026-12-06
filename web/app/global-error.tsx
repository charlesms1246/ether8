"use client"; // Error boundaries must be Client Components.

import Link from "next/link";

// Replaces the root layout when it fails, so it brings its own document and minimal styles.
// It shows no error text: only the digest, which matches the server log and reveals nothing.
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const digest = error instanceof Error && "digest" in error ? String((error as Error & { digest?: string }).digest ?? "") : "";
  return (
    <html lang="en">
      <body
        style={{
          fontFamily: "system-ui, sans-serif",
          lineHeight: 1.5,
          maxWidth: "40rem",
          margin: "3rem auto",
          padding: "0 1.25rem",
          color: "#16181d",
          background: "#ffffff",
        }}
      >
        <title>Ether8: error</title>
        <main role="alert" aria-labelledby="ge-title">
          <h1 id="ge-title">Ether8 could not be shown</h1>
          <p>The page failed to load. No data is shown in its place.</p>
          {digest ? <p>Reference: {digest}</p> : null}
          <p>
            <button
              type="button"
              onClick={() => retry()}
              style={{ font: "inherit", padding: "0.5rem 1rem", border: "1px solid #1d4ed8", background: "#1d4ed8", color: "#fff", borderRadius: "0.4rem" }}
            >
              Try again
            </button>{" "}
            <Link href="/" style={{ color: "#1d4ed8" }}>
              Back to the main page
            </Link>
          </p>
        </main>
      </body>
    </html>
  );
}

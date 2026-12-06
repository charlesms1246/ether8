import Link from "next/link";

export default function NotFound() {
  return (
    <section className="page page-narrow page-head" aria-labelledby="nf-title">
      <h1 id="nf-title">Page not found</h1>
      <p>There is no page at this address. To look up a name, use the search.</p>
      <p>
        <Link href="/">Back to search</Link>
      </p>
    </section>
  );
}

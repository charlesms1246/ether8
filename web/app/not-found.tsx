import Link from "next/link";

export default function NotFound() {
  return (
    <section className="section" aria-labelledby="nf-title">
      <h2 id="nf-title">Page not found</h2>
      <p>There is no page at this address. To look up a name, use the search on the main page.</p>
      <p>
        <Link href="/">Back to all sections</Link>
      </p>
    </section>
  );
}

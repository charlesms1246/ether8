// A plain GET form: it works without JavaScript and keeps the query in the URL.
export function SearchForm({ defaultValue }: { defaultValue?: string }) {
  return (
    <form action="/name" method="get" role="search" className="search">
      <label htmlFor="q">Name to resolve</label>
      <div className="search-row">
        <input
          id="q"
          name="q"
          type="search"
          required
          maxLength={255}
          defaultValue={defaultValue}
          placeholder="best.swap-eth-usd"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="q-help"
        />
        <button type="submit">Resolve</button>
      </div>
      <p id="q-help" className="muted">
        A name under the root, with or without the root suffix; misspellings and unseen variants are allowed.
      </p>
    </form>
  );
}

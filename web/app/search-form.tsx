import { DICTIONARY } from "@ether8/names";
import Form from "next/form";

// Submits to /?q=…, so every answer has a shareable URL. next/form navigates on the client when
// JavaScript is there and falls back to a plain GET form when it is not.
export function SearchForm({ defaultValue }: { defaultValue?: string }) {
  return (
    <Form action="/" role="search">
      <label htmlFor="q" className="sr-only">
        Name to resolve
      </label>
      <div className="search-box">
        <input
          id="q"
          name="q"
          type="search"
          required
          maxLength={255}
          defaultValue={defaultValue}
          placeholder="best.swap-eth-usd"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby="q-scope"
        />
        <button type="submit" className="button">
          Resolve
        </button>
      </div>
      <p id="q-scope" className="scope">
        Names under <span className="name">{DICTIONARY.root}</span>, resolved live on Sepolia through ENSv2. Misspellings are fine.
      </p>
    </Form>
  );
}

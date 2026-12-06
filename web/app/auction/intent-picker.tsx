"use client";

// The intent selector: a GET form, so it also works without JavaScript; with it, choosing navigates.
import Form from "next/form";

export function IntentPicker({ intents, intent }: { intents: string[]; intent: string }) {
  return (
    <Form action="/auction" className="intent-picker">
      <label htmlFor="intent" className="sr-only">
        Intent
      </label>
      <select id="intent" name="intent" defaultValue={intent} onChange={(e) => e.currentTarget.form?.requestSubmit()} className="name">
        {intents.map((i) => (
          <option key={i} value={i}>
            featured.{i}
          </option>
        ))}
      </select>
      <noscript>
        <button type="submit" className="button-quiet">
          Show
        </button>
      </noscript>
    </Form>
  );
}

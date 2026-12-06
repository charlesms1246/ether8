"use client";

// The sponsored title selector: a GET form, so it also works without JavaScript; with it, choosing
// navigates. With one title there is nothing to choose, so it is plain text.
import Form from "next/form";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Listbox, type Option } from "../listbox";

export function IntentPicker({ titles, intent }: { titles: Option[]; intent: string }) {
  const router = useRouter();
  const [value, setValue] = useState(intent);
  if (titles.length <= 1) {
    return <p className="intent-picker intent-single name">{titles[0]?.label ?? intent}</p>;
  }
  return (
    <Form action="/auction" className="intent-picker">
      <Listbox
        id="intent"
        name="intent"
        label="Sponsored title"
        className="name"
        options={titles}
        value={value}
        onChange={(next) => {
          setValue(next);
          router.push(`/auction?intent=${encodeURIComponent(next)}`);
        }}
      />
      <noscript>
        <button type="submit" className="button-quiet">
          Show
        </button>
      </noscript>
    </Form>
  );
}

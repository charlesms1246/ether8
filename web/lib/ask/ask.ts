// Ask mode, browser side: what the model is shown (the bundled dictionary, the same one the
// search box parses with), the call to the chosen provider, and the grammar filter on the reply.
import { DICTIONARY, parseName } from "@ether8/names";
import { dictionaryIntents } from "../intents";
import { callAnthropic } from "./anthropic.ts";
import { type AskCatalog, type AskSettings, buildPrompt, callOpenAICompatible, extractNames, filterNames } from "./providers.ts";

let catalog: AskCatalog | null = null;

export function askCatalog(): AskCatalog {
  catalog ??= {
    root: DICTIONARY.root,
    intents: dictionaryIntents(),
    attributes: Object.keys(DICTIONARY.attributes),
    qualifiers: { organic: Object.keys(DICTIONARY.qualifiers.organic), sponsored: Object.keys(DICTIONARY.qualifiers.sponsored) },
    defaultQualifier: DICTIONARY.defaultQualifier,
  };
  return catalog;
}

/** Up to three canonical names for `need`; throws AskError with a plain message on any failure. */
export async function ask(settings: AskSettings, need: string, signal?: AbortSignal): Promise<string[]> {
  const prompt = buildPrompt(need, askCatalog());
  const text =
    settings.provider === "anthropic"
      ? await callAnthropic(settings.key, settings.model, prompt, { signal })
      : await callOpenAICompatible(settings, prompt, { signal });
  return filterNames(extractNames(text), (name) => parseName(name), DICTIONARY.root);
}

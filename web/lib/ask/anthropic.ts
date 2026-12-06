// Ask mode's Anthropic call: the official SDK, run in the visitor's browser with their own key
// (dangerouslyAllowBrowser sends the direct-browser-access header the API requires for CORS).
import Anthropic from "@anthropic-ai/sdk";
import { AskError, type Prompt, anthropicParams, anthropicText, errorForStatus } from "./providers.ts";

export async function callAnthropic(
  key: string,
  model: string,
  prompt: Prompt,
  options: { signal?: AbortSignal; baseURL?: string } = {},
): Promise<string> {
  const client = new Anthropic({
    apiKey: key.trim(),
    dangerouslyAllowBrowser: true,
    // One retry on a 429 or 5xx is enough for a suggestion; the visitor can ask again.
    maxRetries: 1,
    timeout: 60_000,
    ...(options.baseURL ? { baseURL: options.baseURL } : {}),
  });
  try {
    const message = await client.messages.create(anthropicParams(model.trim(), prompt), { signal: options.signal });
    return anthropicText(message);
  } catch (error) {
    if (error instanceof AskError || error instanceof Anthropic.APIUserAbortError) throw error;
    // Most specific first: connection failures are a subclass of APIError.
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      throw errorForStatus(error.status, "Anthropic");
    }
    if (error instanceof Anthropic.RateLimitError) throw errorForStatus(429, "Anthropic");
    if (error instanceof Anthropic.NotFoundError) throw errorForStatus(404, "Anthropic");
    if (error instanceof Anthropic.APIConnectionError) {
      throw new AskError("network", "Could not reach Anthropic: the network failed or the request was blocked.");
    }
    if (error instanceof Anthropic.APIError && typeof error.status === "number") throw errorForStatus(error.status, "Anthropic");
    throw new AskError("bad_response", "Anthropic's reply could not be read. No suggestions were made.");
  }
}

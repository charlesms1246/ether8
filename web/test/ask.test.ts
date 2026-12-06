// Ask mode: request building, reply parsing for each provider shape, the grammar filter, and the
// two real callers (fetch for OpenAI-compatible, the Anthropic SDK) against a local mock server on
// a random port. No real provider is called. Run with `npm test` (node --test, type stripping).
import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import module from "node:module";
import { after, before, describe, test } from "node:test";
import { callAnthropic } from "../lib/ask/anthropic.ts";
import {
  ASK_CONNECT_ORIGINS,
  type AskCatalog,
  AskError,
  type AskSettings,
  anthropicParams,
  anthropicText,
  buildPrompt,
  callOpenAICompatible,
  checkSettings,
  customBaseURL,
  errorForStatus,
  extractNames,
  filterNames,
  openAIRequest,
  openAIText,
} from "../lib/ask/providers.ts";

// The real grammar, from the repo's source package (Node does not strip types under node_modules,
// so the installed copy cannot be imported here). Its one dependency resolves from web/.
type Hooks = { resolve: (specifier: string, context: { parentURL?: string }, next: (s: string, c: object) => unknown) => unknown };
(module as unknown as { registerHooks: (hooks: Hooks) => void }).registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier, specifier === "@adraffy/ens-normalize" ? { ...context, parentURL: import.meta.url } : context),
});
// A computed specifier, typed as the installed package, keeps tsc from compiling the source copy.
const source = new URL("../../packages/names/src/tokenizer.ts", import.meta.url).href;
const { DICTIONARY, parseName } = (await import(source)) as typeof import("@ether8/names");
const ROOT = DICTIONARY.root;

const CATALOG: AskCatalog = {
  root: ROOT,
  intents: ["swap-eth-usd", "bridge-eth", "audit"],
  attributes: Object.keys(DICTIONARY.attributes),
  qualifiers: { organic: Object.keys(DICTIONARY.qualifiers.organic), sponsored: Object.keys(DICTIONARY.qualifiers.sponsored) },
  defaultQualifier: DICTIONARY.defaultQualifier,
};
const PROMPT = buildPrompt("I want to swap ETH to dollars cheaply", CATALOG);
const filter = (raw: string[]) => filterNames(raw, parseName, ROOT);

describe("prompt and settings", () => {
  test("the prompt carries the catalog, the root and the need as data", () => {
    assert.match(PROMPT.system, /swap-eth-usd, bridge-eth, audit/);
    assert.match(PROMPT.system, new RegExp(`<qualifier>\\.<intent>\\.${ROOT.replace(".", "\\.")}`));
    assert.match(PROMPT.system, /featured/);
    assert.equal(PROMPT.user, "Need:\nI want to swap ETH to dollars cheaply");
    assert.equal(buildPrompt("x".repeat(900), CATALOG).user.length, "Need:\n".length + 500);
  });

  test("custom base URLs: https anywhere, http only on localhost, a pasted endpoint is trimmed", () => {
    assert.deepEqual(customBaseURL("http://localhost:11434/v1/"), { ok: true, url: "http://localhost:11434/v1" });
    assert.deepEqual(customBaseURL("https://llm.example.org/v1/chat/completions?x=1"), { ok: true, url: "https://llm.example.org/v1" });
    assert.equal(customBaseURL("http://llm.example.org/v1").ok, false);
    assert.equal(customBaseURL("https://user:pw@llm.example.org").ok, false);
    assert.equal(customBaseURL("ftp://localhost").ok, false);
    assert.equal(customBaseURL("not a url").ok, false);
  });

  test("settings need a model, a key (except Custom) and a valid custom base", () => {
    assert.equal(checkSettings({ provider: "anthropic", model: "claude-haiku-5-5", key: "k" }), null);
    assert.equal(checkSettings({ provider: "openai", model: "gpt-5-mini", key: " " }), "Paste a key.");
    assert.equal(checkSettings({ provider: "google", model: "", key: "k" }), "Enter a model.");
    assert.equal(checkSettings({ provider: "custom", model: "llama3.2", key: "", baseURL: "http://localhost:11434/v1" }), null);
    assert.notEqual(checkSettings({ provider: "custom", model: "llama3.2", key: "", baseURL: "http://evil.example/v1" }), null);
  });

  test("CSP origins are exactly the four providers and localhost", () => {
    assert.deepEqual(ASK_CONNECT_ORIGINS, [
      "https://api.anthropic.com",
      "https://api.openai.com",
      "https://generativelanguage.googleapis.com",
      "https://openrouter.ai",
      "http://localhost:*",
      "http://127.0.0.1:*",
    ]);
  });
});

describe("request building", () => {
  test("Anthropic: Haiku default gets low effort and a JSON schema; an older model gets no effort", () => {
    const params = anthropicParams("claude-haiku-5-5", PROMPT);
    assert.equal(params.model, "claude-haiku-5-5");
    assert.equal(params.system, PROMPT.system);
    assert.deepEqual(params.messages, [{ role: "user", content: PROMPT.user }]);
    assert.equal(params.output_config.format.type, "json_schema");
    assert.deepEqual(params.output_config.format.schema.required, ["names"]);
    assert.equal((params.output_config as { effort?: string }).effort, "low");
    assert.equal("effort" in anthropicParams("claude-haiku-4-5", PROMPT).output_config, false);
  });

  const shapes: [AskSettings, string, boolean][] = [
    [{ provider: "openai", model: "gpt-5-mini", key: "sk-1" }, "https://api.openai.com/v1/chat/completions", true],
    [{ provider: "google", model: "gemini-flash-latest", key: "AIza1" }, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", true],
    [{ provider: "openrouter", model: "openrouter/auto", key: "sk-or-1" }, "https://openrouter.ai/api/v1/chat/completions", false],
    [{ provider: "custom", model: "llama3.2", key: "", baseURL: "http://localhost:11434/v1" }, "http://localhost:11434/v1/chat/completions", false],
  ];
  for (const [settings, url, jsonMode] of shapes) {
    test(`OpenAI-compatible: ${settings.provider}`, () => {
      const request = openAIRequest(settings, PROMPT);
      assert.equal(request.url, url);
      assert.equal(request.init.method, "POST");
      assert.equal(request.init.credentials, "omit");
      const headers = request.init.headers as Record<string, string>;
      assert.equal(headers.authorization, settings.key ? `Bearer ${settings.key}` : undefined);
      const body = JSON.parse(String(request.init.body));
      assert.equal(body.model, settings.model);
      assert.deepEqual(body.messages.map((m: { role: string }) => m.role), ["system", "user"]);
      assert.equal("response_format" in body, jsonMode);
    });
  }

  test("a bad custom base is a config error before any request", () => {
    assert.throws(() => openAIRequest({ provider: "custom", model: "m", key: "", baseURL: "http://evil.example" }, PROMPT), (e: AskError) => e.kind === "config");
  });
});

describe("reply parsing", () => {
  test("Anthropic: text blocks joined, thinking ignored, refusal and empty are errors", () => {
    const text = anthropicText({ stop_reason: "end_turn", content: [{ type: "thinking" }, { type: "text", text: '{"names":' }, { type: "text", text: '["a"]}' }] });
    assert.equal(text, '{"names":["a"]}');
    assert.throws(() => anthropicText({ stop_reason: "refusal", content: [] }), (e: AskError) => e.kind === "refused");
    assert.throws(() => anthropicText({ stop_reason: "end_turn", content: [{ type: "thinking" }] }), (e: AskError) => e.kind === "bad_response");
  });

  test("OpenAI-compatible: string content, array-of-parts content, refusal, no choices", () => {
    assert.equal(openAIText({ choices: [{ message: { content: '{"names":[]}' } }] }, "X"), '{"names":[]}');
    assert.equal(openAIText({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] }, "X"), "ab");
    assert.throws(() => openAIText({ choices: [{ message: { content: null, refusal: "no" } }] }, "X"), (e: AskError) => e.kind === "refused");
    assert.throws(() => openAIText({ error: { message: "x" } }, "X"), (e: AskError) => e.kind === "bad_response");
  });

  test("names: plain JSON, a bare array, fenced, wrapped in prose; anything else is an error", () => {
    assert.deepEqual(extractNames('{"names":["a","b"]}'), ["a", "b"]);
    assert.deepEqual(extractNames('["a", 3, null, "b"]'), ["a", "b"]);
    assert.deepEqual(extractNames('Sure:\n```json\n{"names": ["a"]}\n```'), ["a"]);
    assert.deepEqual(extractNames('Here you go {"names": ["a"]} hope it helps'), ["a"]);
    assert.throws(() => extractNames("best.swap-eth-usd"), (e: AskError) => e.kind === "bad_response");
    assert.throws(() => extractNames('{"answer": "x"}'), (e: AskError) => e.kind === "bad_response");
  });

  test("status codes map to plain messages", () => {
    assert.equal(errorForStatus(401, "OpenAI").kind, "auth");
    assert.equal(errorForStatus(403, "OpenAI").kind, "auth");
    assert.equal(errorForStatus(429, "OpenAI").kind, "rate_limit");
    assert.equal(errorForStatus(404, "OpenAI").kind, "not_found");
    assert.equal(errorForStatus(500, "OpenAI").kind, "http");
    assert.match(errorForStatus(429, "OpenAI").message, /rate limiting/);
  });
});

describe("grammar filter", () => {
  test("keeps only names the grammar reads, canonical, root-pinned, deduplicated, at most three", () => {
    assert.deepEqual(
      filter([
        `best.swap-eth-usd.${ROOT}`,
        "1st.ethtousdswap", // a synonym spelling: kept as its canonical name, then deduplicated
        "BEST.Swap-ETH-USD",
        "best.swap-eth-usd.evil.eth", // another parent
        "best.swap-eth-usd.eth",
        "best.teleport-eth", // not in the dictionary
        "<img src=x onerror=alert(1)>",
        "lowgasethswap",
        "featured.swap-eth-usd",
        "best.bridge-eth",
      ]),
      [`best.swap-eth-usd.${ROOT}`, `best.swap-eth-lowgas.${ROOT}`, `featured.swap-eth-usd.${ROOT}`],
    );
    assert.deepEqual(filter([]), []);
    assert.deepEqual(filter(["", "   ", "x".repeat(300), ROOT, `a.b.c.swap-eth-usd.${ROOT}`]), []);
  });
});

// ---- Against a local mock server ------------------------------------------------------------

type Seen = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> };
let base = "";
let seen: Seen[] = [];
const MODEL_REPLY = `{"names": ["best.swap-eth-usd", "best.teleport-eth", "best.swap-eth-usd.evil.eth", "cheapest.swap-eth-usd"]}`;

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  seen.push({ method: req.method, url: req.url, headers: req.headers, body });
  const key = String(req.headers.authorization ?? req.headers["x-api-key"] ?? "").replace(/^Bearer /, "");
  const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  };
  if (key === "limited") return send(429, { error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "0" });
  if (key !== "good") return send(401, { error: { type: "authentication_error", message: "invalid x-api-key" } });
  if (body.model === "garbled") return send(200, "<html>not json");
  if (req.url === "/v1/chat/completions") {
    return send(200, { id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: MODEL_REPLY }, finish_reason: "stop" }] });
  }
  if (req.url === "/v1/messages") {
    return send(200, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: MODEL_REPLY }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  send(404, { error: { message: "no route" } });
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const custom = (key: string, model = "llama3.2"): AskSettings => ({ provider: "custom", model, key, baseURL: `${base}/v1` });
const kindOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof AskError ? error.kind : `unexpected: ${error}`;
  }
};

describe("OpenAI-compatible call against a mock server", () => {
  test("a good key: the request reaches /v1/chat/completions and the reply is filtered", async () => {
    seen = [];
    const text = await callOpenAICompatible(custom("good"), PROMPT);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].url, "/v1/chat/completions");
    assert.equal(seen[0].headers.authorization, "Bearer good");
    assert.equal(seen[0].body.model, "llama3.2");
    assert.deepEqual(filter(extractNames(text)), [`best.swap-eth-usd.${ROOT}`, `cheapest.swap-eth-usd.${ROOT}`]);
  });

  test("a bad key, a rate limit, a non-JSON body and an unreachable port are plain errors", async () => {
    assert.equal(await kindOf(callOpenAICompatible(custom("wrong"), PROMPT)), "auth");
    assert.equal(await kindOf(callOpenAICompatible(custom("limited"), PROMPT)), "rate_limit");
    assert.equal(await kindOf(callOpenAICompatible(custom("good", "garbled"), PROMPT)), "bad_response");
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    assert.equal(await kindOf(callOpenAICompatible({ ...custom("good"), baseURL: `http://127.0.0.1:${port}/v1` }, PROMPT)), "network");
  });
});

describe("Anthropic SDK call against a mock server", () => {
  test("a good key: the SDK posts to /v1/messages with the browser-access header and the params", async () => {
    seen = [];
    const text = await callAnthropic("good", "claude-haiku-5-5", PROMPT, { baseURL: base });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/v1/messages");
    // SDK 1.x sends the key as a bearer token.
    assert.equal(seen[0].headers.authorization, "Bearer good");
    assert.equal(seen[0].headers["anthropic-dangerous-direct-browser-access"], "true");
    assert.equal(seen[0].body.model, "claude-haiku-5-5");
    assert.deepEqual(seen[0].body.output_config, anthropicParams("claude-haiku-5-5", PROMPT).output_config);
    assert.deepEqual(filter(extractNames(text)), [`best.swap-eth-usd.${ROOT}`, `cheapest.swap-eth-usd.${ROOT}`]);
  });

  test("a bad key, a rate limit and an unreachable host map to the same plain errors", async () => {
    assert.equal(await kindOf(callAnthropic("wrong", "claude-haiku-5-5", PROMPT, { baseURL: base })), "auth");
    assert.equal(await kindOf(callAnthropic("limited", "claude-haiku-5-5", PROMPT, { baseURL: base })), "rate_limit");
    assert.equal(await kindOf(callAnthropic("good", "claude-haiku-5-5", PROMPT, { baseURL: "http://127.0.0.1:9" })), "network");
  });
});

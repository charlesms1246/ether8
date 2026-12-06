// The agent connector: one MCP endpoint, how to add it to an agent, and its tools by role. The tool
// names and descriptions are the connector's own (packages/connector/src/server.ts).
import { tools } from "@ether8/connector";
import type { Metadata } from "next";
import { Tabs } from "../tabs";
import { CopyButton } from "./copy";
import { type ToolInfo, ToolList } from "./tool-list";

export const metadata: Metadata = { title: "Ether8: connect" };

/** The site's public MCP endpoint (app/mcp/route.ts, deployed). */
const ENDPOINT = "https://ether8.xavio.dev/mcp";

const ROLES: [string, string[]][] = [
  ["Find", ["search", "resolve", "explain", "list_intents", "quote"]],
  ["Buy", ["prepare_purchase", "assemble_purchase", "prepare_settlement"]],
  ["Sponsor", ["auction_status", "check_eligibility", "prepare_bid", "prepare_exit_and_claim", "prepare_open"]],
];

const CLIENTS: { id: string; title: string; where: string; snippet: string }[] = [
  {
    id: "desktop",
    title: "Claude Desktop",
    where: "Settings, Developer, Edit config (claude_desktop_config.json). mcp-remote bridges it to the HTTP endpoint.",
    snippet: JSON.stringify({ mcpServers: { ether8: { command: "npx", args: ["-y", "mcp-remote", ENDPOINT] } } }, null, 2),
  },
  {
    id: "code",
    title: "Claude Code",
    where: "In a terminal:",
    snippet: `claude mcp add --transport http ether8 ${ENDPOINT}`,
  },
  {
    id: "cursor",
    title: "Cursor",
    where: "In ~/.cursor/mcp.json, or .cursor/mcp.json in a project:",
    snippet: JSON.stringify({ mcpServers: { ether8: { url: ENDPOINT } } }, null, 2),
  },
  {
    id: "http",
    title: "HTTP",
    where: "Any client: JSON-RPC over POST, no session needed.",
    snippet: `curl -s ${ENDPOINT} \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
  },
];

export default function ConnectPage() {
  const info = (name: string): ToolInfo[] => tools.filter((t) => t.name === name).map((t) => ({ name: t.name, title: t.title, description: t.description }));
  const grouped = new Set(ROLES.flatMap(([, names]) => names));
  const groups = ROLES.map(([title, names]) => ({ title, tools: names.flatMap(info) }));
  // A tool the connector adds later still shows, until it is given a role here.
  const other = tools.filter((t) => !grouped.has(t.name)).flatMap((t) => info(t.name));
  if (other.length) groups.push({ title: "Other", tools: other });

  return (
    <div className="page connect-page">
      <h1 className="sr-only">Connect an agent to Ether8</h1>
      <div className="connect-grid">
        <section className="connect-panel connect-hub" aria-labelledby="endpoint-title">
          <Hub />
          <h2 id="endpoint-title">MCP endpoint</h2>
          <div className="endpoint">
            <code className="name">{ENDPOINT}</code>
            <CopyButton text={ENDPOINT} label="Copy the endpoint URL" icon />
          </div>
          <p className="safety">Read and prepare only. Your wallet signs; Ether8 never holds keys or moves funds.</p>
        </section>

        <section className="connect-panel connect-steps" aria-labelledby="steps-title">
          <h2 id="steps-title" className="sr-only">
            Get started
          </h2>
          <ol className="steps">
            <li className="step-add">
              <h3>Add the server</h3>
              <Tabs
                label="Agent client"
                className="snippet-tabs"
                tabs={CLIENTS.map((c) => ({
                  id: c.id,
                  title: c.title,
                  panel: (
                    <div className="snippet">
                      <p>{c.where}</p>
                      <pre>
                        <code>{c.snippet}</code>
                      </pre>
                      <CopyButton text={c.snippet} label={`Copy the ${c.title} setup`} />
                    </div>
                  ),
                }))}
              />
            </li>
            <li>
              <h3>Call search</h3>
              <p>
                Ask for a service by name, for example <span className="name">best.swap-eth-usd</span>, or in a few words. The answer is the provider that holds it now.
              </p>
            </li>
            <li>
              <h3>Prepare and sign</h3>
              <p>
                <span className="name">prepare_purchase</span> or <span className="name">prepare_bid</span> returns the steps. Your wallet signs and sends each one.
              </p>
            </li>
          </ol>
        </section>

        <section className="connect-panel connect-tools" aria-labelledby="tools-title">
          <h2 id="tools-title">Tools</h2>
          <ToolList groups={groups} />
        </section>
      </div>
    </div>
  );
}

/** Ether8's /mcp in the centre, the agent clients around it. */
function Hub() {
  const nodes = [
    { x: 56, y: 30, label: "Claude Desktop" },
    { x: 264, y: 30, label: "Claude Code" },
    { x: 56, y: 150, label: "Cursor" },
    { x: 264, y: 150, label: "Any HTTP client" },
  ];
  return (
    <svg className="hub" viewBox="0 0 320 180" role="img" aria-label="Agent clients connect to the Ether8 MCP endpoint">
      {nodes.map((n) => (
        <line key={`l-${n.label}`} x1={160} y1={90} x2={n.x} y2={n.y} className="hub-link" />
      ))}
      {nodes.map((n) => (
        <g key={n.label}>
          <rect x={n.x - 54} y={n.y - 15} width={108} height={30} rx={15} className="hub-client" />
          <text x={n.x} y={n.y + 4} textAnchor="middle" className="hub-client-label">
            {n.label}
          </text>
        </g>
      ))}
      <circle cx={160} cy={90} r={38} className="hub-halo" />
      <circle cx={160} cy={90} r={30} className="hub-core" />
      <text x={160} y={86} textAnchor="middle" className="hub-core-label">
        Ether8
      </text>
      <text x={160} y={101} textAnchor="middle" className="hub-core-path">
        /mcp
      </text>
    </svg>
  );
}

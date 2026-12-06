import type { Metadata } from "next";

export const metadata: Metadata = { title: "Ether8: connect" };

export default function ConnectPage() {
  return (
    <div className="page page-narrow">
      <header className="page-head">
        <h1>Connect</h1>
        <p>Coming next: the agent connector, with the MCP endpoint, its tools and how to add it to an agent.</p>
      </header>
    </div>
  );
}

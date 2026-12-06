"use client";

// The connector's tools by role. Names only, in three short columns; the chosen tool's own
// description (packages/connector/src/server.ts) shows underneath.
import { useState } from "react";

export type ToolInfo = { name: string; title: string; description: string };

export function ToolList({ groups }: { groups: { title: string; tools: ToolInfo[] }[] }) {
  const all = groups.flatMap((g) => g.tools);
  const [chosen, setChosen] = useState(all[0]?.name ?? "");
  const tool = all.find((t) => t.name === chosen) ?? all[0];
  return (
    <div className="tool-list">
      <div>
        {groups.map((g) => (
          <div key={g.title} className="tool-group">
            <h3 id={`tools-${g.title}`}>{g.title}</h3>
            <ul aria-labelledby={`tools-${g.title}`}>
              {g.tools.map((t) => (
                <li key={t.name}>
                  <button
                    type="button"
                    className="tool-name name"
                    aria-pressed={t.name === tool?.name}
                    aria-controls="tool-about"
                    title={t.title}
                    onClick={() => setChosen(t.name)}
                  >
                    {t.name}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {tool ? (
        <p id="tool-about" className="tool-about" aria-live="polite">
          <span className="tool-title">{tool.title}.</span> {tool.description}
        </p>
      ) : null}
    </div>
  );
}

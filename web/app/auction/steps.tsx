"use client";

// Sends the connector's steps from the visitor's wallet, one at a time: each is signed in the wallet,
// then its receipt is awaited before the next is sent, so an approval is mined before the bid that
// needs it. A refusal from the connector is shown as it gave it; Ether8 signs nothing.
import { useState } from "react";
import { type Address, type Hash, publicActions } from "viem";
import { sepolia } from "viem/chains";
import { type Check, ConnectorRefused, type Step } from "@/lib/connector";
import { useWallet } from "../wallet";

const EXPLORER = sepolia.blockExplorers.default.url;

type StepState = "waiting" | "signing" | "mining" | "done" | "failed";
export type Run =
  | { phase: "idle" }
  | { phase: "preparing"; what: string }
  | { phase: "sending"; steps: Step[]; states: StepState[]; hashes: (Hash | null)[]; error?: string; note?: string | null }
  | { phase: "refused"; code: string; reason: string; checks: Check[] }
  | { phase: "error"; text: string };

export const errorText = (error: unknown) =>
  ((error as { shortMessage?: string; message?: string })?.shortMessage ?? (error as Error)?.message ?? "failed").split("\n")[0];

/** Prepare with the connector, then send each step in order from the connected wallet. */
export function useSteps() {
  const { account, client } = useWallet();
  const [run, setRun] = useState<Run>({ phase: "idle" });
  const busy = run.phase === "preparing" || (run.phase === "sending" && run.states.some((s) => s === "signing" || s === "mining"));

  async function start(what: string, prepare: () => Promise<{ steps: Step[]; note: string | null }>) {
    if (!account || !client) return;
    setRun({ phase: "preparing", what });
    let prepared: { steps: Step[]; note: string | null };
    try {
      prepared = await prepare();
    } catch (error) {
      setRun(error instanceof ConnectorRefused ? { phase: "refused", code: error.code, reason: error.reason, checks: error.checks } : { phase: "error", text: errorText(error) });
      return;
    }
    const { steps, note } = prepared;
    const states: StepState[] = steps.map(() => "waiting");
    const hashes: (Hash | null)[] = steps.map(() => null);
    const show = (error?: string) => setRun({ phase: "sending", steps, states: [...states], hashes: [...hashes], error, note });
    const chain = client.extend(publicActions);
    for (let i = 0; i < steps.length; i++) {
      try {
        states[i] = "signing";
        show();
        const step = steps[i];
        hashes[i] = await client.sendTransaction({ account: account as Address, chain: client.chain, to: step.to, data: step.data, value: step.value });
        states[i] = "mining";
        show();
        const receipt = await chain.waitForTransactionReceipt({ hash: hashes[i]! });
        if (receipt.status !== "success") throw new Error("the transaction reverted on chain");
        states[i] = "done";
        show();
      } catch (error) {
        states[i] = "failed";
        show(`Step ${i + 1} of ${steps.length} failed: ${errorText(error).replace(/\.$/, "")}.${i + 1 < steps.length ? " The steps after it were not sent." : ""}`);
        return;
      }
    }
  }

  return { run, busy, start, reset: () => setRun({ phase: "idle" }) };
}

const MARK: Record<StepState, string> = { waiting: "·", signing: "…", mining: "…", done: "✓", failed: "✕" };
const SAY: Record<StepState, string> = {
  waiting: "waiting",
  signing: "confirm it in your wallet",
  mining: "sent; waiting for it to be mined",
  done: "mined",
  failed: "failed",
};

/** The run's progress, its refusal or its error, in a live region. */
export function StepProgress({ run, done }: { run: Run; done: string }) {
  return (
    <div aria-live="polite" className="step-run">
      {run.phase === "preparing" ? <p className="hint">Preparing {run.what} with the connector…</p> : null}
      {run.phase === "refused" ? (
        <div className="bid-error">
          <p>
            The connector refused: {run.reason} <span className="mono">({run.code})</span>
          </p>
          {run.checks.length ? (
            <ul>
              {run.checks.map((c) => (
                <li key={c.check}>
                  <span className="mono">{c.check}</span>: {c.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {run.phase === "error" ? <p className="bid-error">The connector could not prepare this: {run.text}</p> : null}
      {run.phase === "sending" ? (
        <>
          <ol className="checks steps">
            {run.steps.map((s, i) => (
              <li key={i} className={run.states[i] === "done" ? "check-ok" : run.states[i] === "failed" ? "check-bad" : run.states[i] === "waiting" ? "check-unknown" : ""}>
                <span className="check-mark" aria-hidden="true">
                  {MARK[run.states[i]]}
                </span>
                <span>
                  {i + 1}. {s.description || "transaction"}
                  <span className="check-why">
                    {SAY[run.states[i]]}
                    {run.hashes[i] ? (
                      <>
                        {" · "}
                        <a className="mono" href={`${EXPLORER}/tx/${run.hashes[i]}`} rel="noreferrer" target="_blank">
                          {run.hashes[i]!.slice(0, 10)}…
                        </a>
                      </>
                    ) : null}
                  </span>
                </span>
              </li>
            ))}
          </ol>
          {run.error ? <p className="bid-error">{run.error}</p> : null}
          {run.states.every((s) => s === "done") ? <p className="bid-ok">{done}{run.note ? ` ${run.note}` : ""}</p> : null}
        </>
      ) : null}
    </div>
  );
}

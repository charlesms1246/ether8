// What a prober measures and commits to. Pure functions only.
import { type Address, type Hex, encodeAbiParameters, keccak256 } from "viem";

export type Sample = { ok: boolean; latencyMs: number; body?: unknown };

export type Measurement = {
  /** Median latency of successful calls in milliseconds; the timeout if none succeeded. */
  latencyP50: number;
  /** Successful calls per 10,000. */
  availabilityBps: number;
  /** Every successful answer had the expected shape, and there was at least one. */
  schemaOk: boolean;
};

/** Required response fields and their JSON types. */
export type Shape = Record<string, "string" | "number" | "boolean" | "object" | "array">;

export function matchesShape(body: unknown, shape: Shape): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  return Object.entries(shape).every(([field, type]) => {
    const value = (body as Record<string, unknown>)[field];
    if (type === "array") return Array.isArray(value);
    if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
    return typeof value === type;
  });
}

export function summarize(samples: Sample[], shape: Shape, timeoutMs: number): Measurement {
  const good = samples.filter((s) => s.ok);
  const latencies = good.map((s) => s.latencyMs).sort((a, b) => a - b);
  return {
    latencyP50: good.length ? Math.round(latencies[Math.ceil(latencies.length / 2) - 1]) : timeoutMs,
    availabilityBps: samples.length ? Math.floor((good.length * 10_000) / samples.length) : 0,
    schemaOk: good.length > 0 && good.every((s) => matchesShape(s.body, shape)),
  };
}

/** The scripted dishonest report: far from any honest median on every metric. */
export function lie(honest: Measurement): Measurement {
  return {
    latencyP50: honest.latencyP50 * 10 + 1000,
    availabilityBps: honest.availabilityBps >= 5000 ? 0 : 10_000,
    schemaOk: !honest.schemaOk,
  };
}

/**
 * The prober and epoch are inside the hash, so another prober cannot copy a commitment and
 * later repeat the reveal.
 */
export function commitment(prober: Address, epoch: bigint, provider: Address, m: Measurement, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint64" },
        { type: "address" },
        { type: "uint32" },
        { type: "uint16" },
        { type: "bool" },
        { type: "bytes32" },
      ],
      [prober, epoch, provider, m.latencyP50, m.availabilityBps, m.schemaOk, salt],
    ),
  );
}

/**
 * `count` call times in [start, end): the arrivals of a Poisson process conditioned on their
 * number, which are independent uniform times. `random` must not be predictable by providers.
 */
export function arrivals(count: number, start: number, end: number, random: () => number): number[] {
  return Array.from({ length: count }, () => start + random() * (end - start)).sort((a, b) => a - b);
}

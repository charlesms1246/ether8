// Provider names for addresses, from the live provider listing; an unknown address stays bare.
import { liveProviders } from "@/lib/live";

export async function providerLabels(): Promise<Map<string, string>> {
  const result = await liveProviders();
  const labels = new Map<string, string>();
  if (result.ok) for (const p of result.value.providers) if (p.label) labels.set(p.address, p.label);
  return labels;
}

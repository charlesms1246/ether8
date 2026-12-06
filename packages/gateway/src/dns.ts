// DNS wire format for names (RFC 1035 labels), as ENSIP-10 passes them to `resolve(bytes,bytes)`.
import { type Hex, bytesToHex, hexToBytes } from "viem";

export function dnsEncode(name: string): Hex {
  const out: number[] = [];
  for (const label of name.split(".").filter((l) => l !== "")) {
    const bytes = new TextEncoder().encode(label);
    if (bytes.length > 255) throw new Error("label too long");
    out.push(bytes.length, ...bytes);
  }
  out.push(0);
  return bytesToHex(Uint8Array.from(out));
}

export function dnsDecode(encoded: Hex): string {
  const bytes = hexToBytes(encoded);
  const labels: string[] = [];
  let i = 0;
  for (;;) {
    if (i >= bytes.length) throw new Error("unterminated DNS name");
    const size = bytes[i++];
    if (size === 0) break;
    if (i + size > bytes.length) throw new Error("truncated DNS label");
    const label = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(i, i + size));
    if (label.includes(".")) throw new Error("label contains a dot");
    labels.push(label);
    i += size;
  }
  if (i !== bytes.length) throw new Error("trailing bytes after DNS name");
  return labels.join(".");
}

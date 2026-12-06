// A body read with its size counted as it arrives.
/** The body as text, counting bytes as they arrive: Content-Length may be missing or false. Null if over `max`. */
export async function boundedText(source: { body: ReadableStream<Uint8Array> | null }, max: number): Promise<string | null> {
  if (!source.body) return "";
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

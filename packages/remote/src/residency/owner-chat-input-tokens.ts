const MAX_COUNT_RESPONSE_BYTES = 4096;

/** Require a terminal bounded reply before treating the read-only count dial as settled. */
export async function readChatInputTokens(response: Response): Promise<number | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_COUNT_RESPONSE_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw new Error("CountResponseTooLarge");
    }
    chunks.push(chunk.value);
  }
  if (response.status !== 200) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const count = (value as Record<string, unknown>)["input_tokens"];
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0
      ? count
      : undefined;
  } catch {
    return undefined;
  }
}

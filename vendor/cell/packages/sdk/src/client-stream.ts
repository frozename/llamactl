import { DeferError } from "./client-api.js";

export const maxLineBytes = 16777216;

export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        throw new DeferError("transport");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

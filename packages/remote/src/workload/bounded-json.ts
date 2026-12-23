// Control-plane JSON and text probes must never buffer an unbounded body: the callers'
// schemas cap the valid payload well below these limits, so anything larger is
// a broken or hostile engine and is released unread. Mirrors observed-models.

type BoundedJson = { ok: true; value: unknown } | { ok: false };

export async function readBoundedJson(response: Response, maxBytes: number): Promise<BoundedJson> {
  if (response.body === null) return { ok: false };
  const reader = response.body.getReader();
  try {
    if (!response.ok) return { ok: false };
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return { ok: false };
      text += decoder.decode(value, { stream: true });
    }
    try {
      return { ok: true, value: JSON.parse(text + decoder.decode()) };
    } catch {
      return { ok: false };
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function readBoundedTextPrefix(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let bytes = 0;
  let text = "";
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - bytes;
      const truncated = value.byteLength > remaining;
      const chunk = truncated ? value.subarray(0, remaining) : value;
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: !truncated });
      if (truncated) break;
    }
    return text + decoder.decode();
  } catch {
    return text;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

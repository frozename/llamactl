// Control-plane JSON probes must never buffer an unbounded body: the callers'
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

// Bounded reads for gateway reload replies: an error body is a diagnostic,
// never a payload, so it must not be buffered whole by a chatty gateway.

/**
 * Cap on the bytes pulled from a failed reload reply before we stop.
 *
 * The preview the handlers print is `slice(0, 500)` — 500 UTF-16 code
 * units, which encode to at most 2000 UTF-8 bytes (worst case 2 bytes per
 * code unit: a 4-byte astral char is 2 code units). 4096 therefore always
 * covers the preview the handlers already print, with room for a split
 * multi-byte sequence at the boundary.
 */
export const GATEWAY_RELOAD_ERROR_PREVIEW_MAX_BYTES = 4096;

/**
 * Read at most {@link GATEWAY_RELOAD_ERROR_PREVIEW_MAX_BYTES} of the reply
 * as text, then cancel whatever is left. A read failure yields `""`, which
 * matches the `.catch(() => "")` semantics this replaces.
 */
export async function readReloadErrorPreview(res: Response): Promise<string> {
  if (res.body === null) return "";

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < GATEWAY_RELOAD_ERROR_PREVIEW_MAX_BYTES) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return text.slice(0, 500);
}

/**
 * Drop an unread reply (the ok path never consumes the body). Cancelling
 * releases the connection instead of leaving the stream for GC. Never
 * throws: a release failure must not turn a successful reload into a
 * failure.
 */
export async function releaseReloadReply(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

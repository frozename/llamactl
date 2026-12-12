/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects/resolves matchers are typed as void. */
// Part of #335
import { describe, expect, test } from "bun:test";

import { ENGINE_PROBE_MAX_BODY_BYTES, readProbeBodyText } from "../../src/engines/lifecycle.js";

const CAP = ENGINE_PROBE_MAX_BODY_BYTES;
const CHUNK = 64 * 1024;

const encoder = new TextEncoder();

type PullState = { pulledBytes: number; cancelled: boolean };
type TrackedBody = { response: Response; state: PullState };

// Reports what the reader actually pulled, so a refusal pins "stopped here", not "read it all and threw".
function trackedBody(chunks: readonly Uint8Array[], init?: ResponseInit): TrackedBody {
  const state: PullState = { pulledBytes: 0, cancelled: false };
  let next = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        const chunk = chunks[next];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        next += 1;
        state.pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { response: new Response(stream, init), state };
}

function splitBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
    offset += chunkSize;
  }
  return chunks;
}

function textChunks(text: string, chunkSize = 64 * 1024): Uint8Array[] {
  return splitBytes(encoder.encode(text), chunkSize);
}

function byteChunks(totalBytes: number, chunkSize: number): Uint8Array[] {
  const bytes = new Uint8Array(totalBytes);
  bytes.fill(0x61);
  return splitBytes(bytes, chunkSize);
}

function declaredHeader(value: string): ResponseInit {
  return { headers: { "content-length": value } };
}

function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

describe("readProbeBodyText declared-length gate", () => {
  test("P1: an over-cap content-length is refused before the body is pulled", async () => {
    const body = trackedBody(textChunks('{"data":[{"id":"m"}]}'), declaredHeader(String(CAP + 1)));
    await expect(readProbeBodyText(body.response, CAP)).rejects.toThrow(
      `engine probe body declares ${String(CAP + 1)} bytes, cap is ${String(CAP)}`,
    );
    expect(body.state.pulledBytes).toBe(0);
    expect(body.state.cancelled).toBe(true);
  });

  test("P2: a content-length sitting exactly on the cap is read, not refused", async () => {
    const body = trackedBody(textChunks("ok"), declaredHeader(String(CAP)));
    await expect(readProbeBodyText(body.response, CAP)).resolves.toBe("ok");
    expect(body.state.pulledBytes).toBe(2);
    expect(body.state.cancelled).toBe(false);
  });

  test("P3: a null body that declares an over-cap length is still refused", async () => {
    const response = new Response(null, declaredHeader(String(CAP + 1)));
    expect(response.body).toBeNull();
    await expect(readProbeBodyText(response, CAP)).rejects.toThrow(
      `engine probe body declares ${String(CAP + 1)} bytes, cap is ${String(CAP)}`,
    );
  });

  test("P4: an absent or non-numeric content-length cannot gate the read", async () => {
    const missing = trackedBody(textChunks("ok"));
    await expect(readProbeBodyText(missing.response, CAP)).resolves.toBe("ok");

    const junk = trackedBody(textChunks("ok"), declaredHeader("banana"));
    await expect(readProbeBodyText(junk.response, 2)).resolves.toBe("ok");
    expect(junk.state.pulledBytes).toBe(2);
    expect(junk.state.cancelled).toBe(false);
  });
});

describe("readProbeBodyText streamed cap", () => {
  test("P5: a streamed body that lands exactly on the cap is returned in full", async () => {
    const body = trackedBody(byteChunks(CAP, CHUNK));
    const text = await readProbeBodyText(body.response, CAP);
    expect(text.length).toBe(CAP);
    expect(body.state.pulledBytes).toBe(CAP);
    expect(body.state.cancelled).toBe(false);
  });

  test("P6: the chunk that crosses the cap is refused and the reader stops pulling", async () => {
    const body = trackedBody(byteChunks(2 * CAP, CHUNK));
    await expect(readProbeBodyText(body.response, CAP)).rejects.toThrow(
      `engine probe body exceeded ${String(CAP)} bytes`,
    );
    expect(body.state.pulledBytes).toBeGreaterThanOrEqual(CAP + 1);
    expect(body.state.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(body.state.cancelled).toBe(true);
  });

  test("P7: an understated content-length cannot bypass the streamed cap", async () => {
    const body = trackedBody(textChunks("a".repeat(40), 8), declaredHeader("1"));
    await expect(readProbeBodyText(body.response, 16)).rejects.toThrow(
      "engine probe body exceeded 16 bytes",
    );
    expect(body.state.pulledBytes).toBeLessThanOrEqual(24);
    expect(body.state.cancelled).toBe(true);
  });

  test("P8: a zero cap accepts an empty stream and refuses the first byte", async () => {
    const empty = trackedBody([]);
    await expect(readProbeBodyText(empty.response, 0)).resolves.toBe("");
    expect(empty.state.cancelled).toBe(false);

    const one = trackedBody(textChunks("a"));
    await expect(readProbeBodyText(one.response, 0)).rejects.toThrow(
      "engine probe body exceeded 0 bytes",
    );
    expect(one.state.cancelled).toBe(true);
  });

  test("P9: zero-length chunks neither count against the cap nor end the read", async () => {
    const nothing = new Uint8Array(0);
    const body = trackedBody([nothing, ...textChunks("ok"), nothing]);
    await expect(readProbeBodyText(body.response, 2)).resolves.toBe("ok");
    expect(body.state.pulledBytes).toBe(2);
    expect(body.state.cancelled).toBe(false);
  });
});

describe("readProbeBodyText abort gate", () => {
  test("P10: an already-aborted signal cancels the unread body and rejects", async () => {
    const body = trackedBody(textChunks('{"data":[]}'));
    await expect(readProbeBodyText(body.response, CAP, abortedSignal())).rejects.toThrow(
      "engine probe body read aborted",
    );
    expect(body.state.pulledBytes).toBe(0);
    expect(body.state.cancelled).toBe(true);
  });

  test("P11: the declared-length refusal wins over an aborted signal", async () => {
    const body = trackedBody(textChunks("ok"), declaredHeader(String(CAP + 1)));
    await expect(readProbeBodyText(body.response, CAP, abortedSignal())).rejects.toThrow(
      `engine probe body declares ${String(CAP + 1)} bytes, cap is ${String(CAP)}`,
    );
    expect(body.state.pulledBytes).toBe(0);
  });

  test("P12: a null body resolves empty even when the signal is already aborted", async () => {
    await expect(readProbeBodyText(new Response(null), CAP, abortedSignal())).resolves.toBe("");
  });

  test("P13: an armed signal that never fires leaves the read untouched", async () => {
    const controller = new AbortController();
    const ready = '{"status":"ready"}';
    const body = trackedBody(textChunks(ready, 4));
    const text = await readProbeBodyText(body.response, CAP, controller.signal);
    expect(text).toBe(ready);
    expect(body.state.pulledBytes).toBe(encoder.encode(ready).byteLength);
    expect(body.state.cancelled).toBe(false);
  });
});

describe("readProbeBodyText decoding", () => {
  test("P14: a code point split across chunks decodes whole", async () => {
    const text = '{"m":"é中🚀"}';
    const body = trackedBody(splitBytes(encoder.encode(text), 3));
    await expect(readProbeBodyText(body.response, 64)).resolves.toBe(text);
  });

  test("P15: the cap counts UTF-8 bytes, not UTF-16 code units", async () => {
    const accents = "é".repeat(8);
    expect(accents.length).toBe(8);
    expect(encoder.encode(accents).byteLength).toBe(16);

    const at = trackedBody(textChunks(accents, 5));
    await expect(readProbeBodyText(at.response, 16)).resolves.toBe(accents);

    const over = trackedBody(textChunks(accents, 5));
    await expect(readProbeBodyText(over.response, 15)).rejects.toThrow(
      "engine probe body exceeded 15 bytes",
    );
  });

  test("P16: a leading BOM is stripped from the text but still counts against the cap", async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode("{}")]);
    const stripped = trackedBody(splitBytes(withBom, 2));
    await expect(readProbeBodyText(stripped.response, 5)).resolves.toBe("{}");

    const tight = trackedBody(splitBytes(withBom, 2));
    await expect(readProbeBodyText(tight.response, 4)).rejects.toThrow(
      "engine probe body exceeded 4 bytes",
    );
  });

  test("P17: malformed UTF-8 becomes replacement text instead of throwing", async () => {
    const invalid = trackedBody([new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])]);
    await expect(readProbeBodyText(invalid.response, 16)).resolves.toBe("{\uFFFD\uFFFD}");

    const truncatedTail = trackedBody([encoder.encode("aé").subarray(0, 2)]);
    await expect(readProbeBodyText(truncatedTail.response, 16)).resolves.toBe("a\uFFFD");
  });

  test("P18: NUL and control bytes survive the decode rather than truncating the text", async () => {
    const body = trackedBody(textChunks("a\u0000b\u001cc"));
    await expect(readProbeBodyText(body.response, 16)).resolves.toBe("a\u0000b\u001cc");
  });
});

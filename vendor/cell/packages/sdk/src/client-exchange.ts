import { AcquireResponseSchema, type DataPlaneVerb } from "@cell/contract";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import {
  type DataBody,
  type DataSend,
  dataTransport,
  encodeHeader,
  replyCap,
} from "./client-data.js";

export type DataExchangeReply = {
  readonly rc: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
};

/**
 * One data-plane verb. Stdin carries the header line, then any body.
 * Resolve once the node has replied and both output streams are complete.
 * The embedder bounds the exchange's duration.
 */
export type DataExchange = (
  verb: DataPlaneVerb,
  stdin: ReadableStream<Uint8Array>,
) => Promise<DataExchangeReply>;

type StdinState = {
  sent: boolean;
  bodyError?: DeferError;
};

async function closeUnreadArchive(archive: AsyncIterable<Uint8Array>): Promise<void> {
  const iterator = archive[Symbol.asyncIterator]();
  try {
    // Returning an unstarted generator skips its finally block.
    await iterator.next();
  } finally {
    await iterator.return?.();
  }
}

async function* stdinChunks(
  header: Uint8Array,
  body: DataBody | undefined,
  state: StdinState,
): AsyncGenerator<Uint8Array, void> {
  const invalidLength = (): never => {
    throw new DeferError("client_error");
  };
  let pastHeader = false;
  try {
    yield header;
    pastHeader = true;
    if (body === undefined) return;
    let length = 0;
    for await (const chunk of body.archive) {
      length += chunk.length;
      if (length > body.bytes) invalidLength();
      yield chunk;
    }
    if (length !== body.bytes) invalidLength();
  } catch (error: unknown) {
    state.bodyError = error instanceof DeferError ? error : new DeferError("client_error");
    throw state.bodyError;
  } finally {
    if (!pastHeader && body !== undefined) await closeUnreadArchive(body.archive);
  }
}

function exchangeStdin(
  header: Uint8Array,
  body: DataBody | undefined,
  state: StdinState,
): { stdin: ReadableStream<Uint8Array>; discard: () => Promise<void> } {
  const chunks = stdinChunks(header, body, state);
  // Enter the generator's cleanup scope even if the exchange never pulls the header.
  let first: ReturnType<typeof chunks.next> | undefined = chunks.next();
  let cancellation: Promise<void> | undefined;
  let inputController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancel = async (): Promise<void> => {
    await chunks.return(undefined);
  };
  const stdin = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        inputController = controller;
      },
      async pull(controller): Promise<void> {
        const next = first ?? chunks.next();
        first = undefined;
        const chunk = await next;
        if (cancellation !== undefined) return;
        if (chunk.done === true) {
          state.sent = true;
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      },
      cancel(): Promise<void> {
        return (cancellation ??= cancel());
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stdin,
    discard(): Promise<void> {
      if (cancellation !== undefined) return cancellation;
      if (!stdin.locked) return stdin.cancel();
      // Only the embedder can cancel through its reader once it locks stdin.
      inputController?.error(new DeferError("transport"));
      return (cancellation = cancel());
    },
  };
}

/** Connect over an in-process data-plane exchange without imposing a timeout. */
export function createExchangeConnect(exchange: DataExchange): RunClientDependencies["connect"] {
  const send: DataSend = async (request, body, exec) => {
    const header = encodeHeader(request);
    const state: StdinState = { sent: false };
    const { stdin, discard } = exchangeStdin(header, body, state);
    let reply: DataExchangeReply;
    try {
      reply = await exchange(request.verb, stdin);
    } catch (error: unknown) {
      if (!state.sent && state.bodyError === undefined) await discard().catch(() => undefined);
      if (state.bodyError !== undefined) throw state.bodyError;
      if (error instanceof DeferError) throw error;
      throw new DeferError("transport");
    }
    if (!state.sent && state.bodyError === undefined) await discard().catch(() => undefined);
    if (state.bodyError !== undefined) throw state.bodyError;
    const cap = replyCap(exec);
    if (reply.stdout.length > cap || reply.stderr.length > cap) throw new DeferError("transport");
    return { rc: reply.rc, stdout: reply.stdout, stderr: reply.stderr, sent: state.sent };
  };
  return (grant) => {
    const parsed = AcquireResponseSchema.safeParse(grant);
    if (!parsed.success || !parsed.data.ok) return Promise.reject(new DeferError("transport"));
    return Promise.resolve(dataTransport(send));
  };
}

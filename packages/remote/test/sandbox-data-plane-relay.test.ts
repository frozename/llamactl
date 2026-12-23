import { type DataPlaneError, encodeDataPlaneError } from "@cell/contract";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { once } from "node:events";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { relayDataPlane } from "../src/sandbox/data-plane-relay-client.js";
import {
  dataPlaneSocketPath,
  encodeFrame,
  EXIT,
  FrameDecoder,
  HEADER,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  relayError,
  STDERR,
  STDIN,
  STDIN_EOF,
  STDOUT,
} from "../src/sandbox/data-plane-relay-frames.js";
import { type RelayLimits, startDataPlaneRelay } from "../src/sandbox/data-plane-relay-server.js";

type Handle = Parameters<typeof startDataPlaneRelay>[0]["handle"];
type Relay = Awaited<ReturnType<typeof startDataPlaneRelay>>;
const utf8 = new TextEncoder();
const header = { v: 1, clientId: "ci", originalCommand: "hello" } as const;
const unavailable = "@@SANDBOX-ERR unavailable Backend unavailable@@\n";
let dir: string;
let root: string;
let socketPath: string;
let relay: Relay | undefined;
let sockets: Socket[];

function frameHeader(value: unknown = header): Uint8Array {
  return encodeFrame(HEADER, utf8.encode(JSON.stringify(value)));
}

function wirePrefix(type: number, bytes: number): Buffer {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt8(type);
  prefix.writeUInt32BE(bytes, 1);
  return prefix;
}

function emptyInput(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start: (controller): void => {
      controller.close();
    },
  });
}

const fastLimits = {
  firstInputTimeoutMs: 150,
  drainTimeoutMs: 150,
  endGraceMs: 100,
  maxConnectionsPerClient: 8,
} satisfies Partial<RelayLimits>;

async function listen(
  handle: Handle = () => Promise.resolve(0),
  limits?: Partial<RelayLimits>,
): Promise<Relay> {
  relay = await startDataPlaneRelay({ socketPath, handle, ...(limits ? { limits } : {}) });
  return relay;
}

async function request(
  stdin = emptyInput(),
  path = socketPath,
  clientId: string = header.clientId,
): Promise<{ exit: number; output: string[] }> {
  const output: string[] = [];
  const exit = await relayDataPlane({
    socketPath: path,
    clientId,
    originalCommand: header.originalCommand,
    stdin,
    writeOut: (bytes) => output.push(`out:${Buffer.from(bytes).toString()}`),
    writeErr: (bytes) => output.push(`err:${Buffer.from(bytes).toString()}`),
  });
  return { exit, output };
}

async function requestBytes(clientId: string): Promise<{ exit: number; outBytes: number }> {
  let outBytes = 0;
  const exit = await relayDataPlane({
    socketPath,
    clientId,
    originalCommand: header.originalCommand,
    stdin: emptyInput(),
    writeOut: (bytes) => {
      outBytes += bytes.length;
    },
    writeErr: () => undefined,
  });
  return { exit, outBytes };
}

function connect(): Socket {
  const socket = createConnection(socketPath);
  sockets.push(socket);
  return socket;
}

async function openPaused(clientId: string = header.clientId): Promise<Socket> {
  const socket = connect();
  socket.on("error", () => undefined);
  await once(socket, "connect");
  socket.write(frameHeader({ ...header, clientId }));
  socket.write(encodeFrame(STDIN_EOF, new Uint8Array()));
  socket.pause();
  return socket;
}

// Reads at most `bytes` every `everyMs` until the socket ends or `forMs`
// passes, so the relay sees a reader that keeps making slow progress.
async function readSlowly(
  socket: Socket,
  bytes: number,
  everyMs: number,
  forMs: number,
): Promise<{ ended: boolean; frames: { type: number; payload: Uint8Array }[] }> {
  const received: Buffer[] = [];
  const until = Date.now() + forMs;
  while (!socket.destroyed && !socket.readableEnded && Date.now() < until) {
    const chunk = (socket.read(bytes) ?? socket.read()) as Buffer | null;
    if (chunk !== null) {
      received.push(chunk);
    }
    await Bun.sleep(everyMs);
  }
  return {
    ended: socket.destroyed || socket.readableEnded,
    frames: [...new FrameDecoder().read(Buffer.concat(received))],
  };
}

// Flowing mode hands each chunk over as soon as it is read, so nothing is
// left in the socket's own buffer when the relay closes the connection.
async function readToClose(socket: Socket): Promise<{ type: number; payload: Uint8Array }[]> {
  const received: Buffer[] = [];
  const closed = once(socket, "close");
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  socket.resume();
  await closed;
  return [...new FrameDecoder().read(Buffer.concat(received))];
}

async function listenRaw(onConnect: (socket: Socket) => void): Promise<Server> {
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  const server = createServer(onConnect);
  const listening = once(server, "listening");
  server.listen(socketPath);
  await listening;
  return server;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lsx-"));
  root = join(dir, "c");
  mkdirSync(root);
  socketPath = dataPlaneSocketPath(root);
  sockets = [];
  relay = undefined;
});

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  try {
    await relay?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decodes every frame across byte boundaries and preserves binary payloads", () => {
  const cases = [
    [HEADER, utf8.encode("header")],
    [STDIN, Uint8Array.of(255, 0, 128)],
    [STDIN_EOF, new Uint8Array()],
    [STDOUT, utf8.encode("out")],
    [STDERR, utf8.encode("err")],
    [EXIT, Uint8Array.of(254)],
  ] as const;
  const wire = Buffer.concat(cases.map(([type, payload]) => encodeFrame(type, payload)));
  const decoder = new FrameDecoder();
  expect(Array.from(wire).flatMap((byte) => [...decoder.read(Uint8Array.of(byte))])).toEqual(
    cases.map(([type, payload]) => ({ type, payload })),
  );
  expect([...new FrameDecoder().read(wire)]).toEqual(
    cases.map(([type, payload]) => ({ type, payload })),
  );
});

test.each([
  [99, 0],
  [STDIN, MAX_FRAME_BYTES + 1],
  [HEADER, MAX_HEADER_BYTES + 1],
  [STDIN_EOF, 1],
  [EXIT, 0],
])("refuses invalid frame prefix type %i and length %i before buffering payload", (type, bytes) => {
  expect(() => [...new FrameDecoder().read(wirePrefix(type, bytes))]).toThrow();
});

const invalidHeaders: [string, Uint8Array][] = [
  ["extra key", frameHeader({ ...header, extra: true })],
  ["missing client", frameHeader({ v: 1, originalCommand: "hello" })],
  ["unsupported version", frameHeader({ ...header, v: 2 })],
  ["bad id", frameHeader({ ...header, clientId: "a b" })],
  ["bad command", frameHeader({ ...header, originalCommand: "hello extra" })],
  ["second header", Buffer.concat([frameHeader(), frameHeader()])],
  ["stdin before header", encodeFrame(STDIN, Uint8Array.of(1))],
  ["unknown frame", wirePrefix(99, 0)],
  ["oversize header", wirePrefix(HEADER, MAX_HEADER_BYTES + 1)],
  ["invalid UTF-8", encodeFrame(HEADER, Uint8Array.of(0xff))],
];

test.each(invalidHeaders)(
  "closes a bad relay request with %s before dispatch",
  async (_label, wire) => {
    const handle = mock(() => Promise.resolve(0));
    await listen(handle);
    const socket = connect();
    const closed = once(socket, "close");
    await once(socket, "connect");
    socket.write(wire);
    await closed;
    expect(handle).not.toHaveBeenCalled();
  },
);

test("preserves stdin across large and small frames and closes it at protocol EOF", async () => {
  const chunks = [
    Buffer.alloc(MAX_FRAME_BYTES * 3 + 7, 249),
    ...Array.from({ length: 128 }, (_, index) => Buffer.from([index])),
  ];
  const all = Buffer.concat(chunks);
  const stdin = new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  const drained = Promise.withResolvers<ArrayBuffer>();
  const reading = Promise.withResolvers<undefined>();
  await listen(async (request) => {
    expect(request.clientId).toBe("ci");
    expect(request.originalCommand).toBe("hello");
    await reading.promise;
    drained.resolve(await new Response(request.stdin).arrayBuffer());
    return 0;
  });
  const done = request(stdin);
  await Bun.sleep(10);
  reading.resolve(undefined);
  expect(await done).toEqual({ exit: 0, output: [] });
  expect(Buffer.from(await drained.promise).equals(all)).toBe(true);
});

test("preserves output interleaving and the handler's exit byte", async () => {
  await listen(async ({ stdin, stdout, stderr }) => {
    await new Response(stdin).arrayBuffer();
    stdout(utf8.encode("a"));
    stderr(utf8.encode("b"));
    stdout(utf8.encode("c"));
    stderr(utf8.encode("d"));
    return 217;
  });
  expect(await request()).toEqual({ exit: 217, output: ["out:a", "err:b", "out:c", "err:d"] });
});

test("an early disconnect errors the pending stdin read", async () => {
  const ready = Promise.withResolvers<undefined>();
  const aborted = Promise.withResolvers<unknown>();
  await listen(async ({ stdin }) => {
    const read = stdin.getReader().read();
    ready.resolve(undefined);
    await read.catch((error: unknown) => {
      aborted.resolve(error);
    });
    return 0;
  });
  const socket = connect();
  await once(socket, "connect");
  socket.write(frameHeader());
  await ready.promise;
  socket.destroy();
  expect(await aborted.promise).toMatchObject({ message: "Data-plane relay disconnected" });
});

test("a handler rejection reports the relay unavailable", async () => {
  await listen(() => Promise.reject(new Error("handler failed")));
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test.each([-1, 0.5, 256])("rejects an out-of-range handler status %j", async (status) => {
  await listen(() => Promise.resolve(status));
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test("a missing socket reports the relay unavailable", async () => {
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test("an invalid reply frame reports the relay unavailable", async () => {
  const server = await listenRaw((socket) => {
    socket.resume();
    socket.end(wirePrefix(255, 0));
  });
  try {
    expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
  } finally {
    await closeServer(server);
  }
});

test("agent shutdown drops active connections and reports the relay unavailable", async () => {
  const entered = Promise.withResolvers<undefined>();
  const server = await listen(async ({ stdin }) => {
    entered.resolve(undefined);
    await stdin.getReader().read();
    return 0;
  });
  const active = request(new ReadableStream());
  await entered.promise;
  await server.close();
  expect(await active).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test("allocates at most 32 simultaneous relay connections", async () => {
  const full = Promise.withResolvers<undefined>();
  let calls = 0;
  await listen(async ({ stdin }) => {
    if (++calls === 32) {
      full.resolve(undefined);
    }
    await stdin.getReader().read();
    return 0;
  });
  for (let count = 0; count < 32; count++) {
    const socket = connect();
    await once(socket, "connect");
    socket.write(frameHeader({ ...header, clientId: `c${count.toString()}` }));
  }
  await full.promise;
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
  expect(calls).toBe(32);
});

test("a stalled reader is dropped after the drain deadline and frees its slot", async () => {
  const payload = new Uint8Array(8 * 1024 * 1024);
  const full = Promise.withResolvers<undefined>();
  let entered = 0;
  await listen(({ stdout }) => {
    if (++entered === 32) {
      full.resolve(undefined);
    }
    stdout(payload);
    return Promise.resolve(0);
  }, fastLimits);
  for (let count = 0; count < 32; count++) {
    const socket = connect();
    await once(socket, "connect");
    socket.write(frameHeader({ ...header, clientId: `p${count.toString()}` }));
    socket.write(encodeFrame(STDIN_EOF, new Uint8Array()));
    socket.pause();
  }
  await full.promise;
  await Bun.sleep(fastLimits.drainTimeoutMs * 4);
  const reply = await requestBytes("reader");
  expect(reply.exit).toBe(0);
  expect(reply.outBytes).toBe(8 * 1024 * 1024);
});

test("one client cannot exhaust the relay with header-only connections", async () => {
  const seen = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  let attackerCalls = 0;
  let attackerClosed = 0;
  await listen(async ({ clientId }) => {
    if (clientId !== "attacker") {
      return 0;
    }
    if (++attackerCalls === fastLimits.maxConnectionsPerClient) {
      seen.resolve(undefined);
    }
    await new Promise<number>(() => undefined);
    return 0;
  }, fastLimits);
  for (let count = 0; count < 32; count++) {
    const socket = connect();
    socket.once("close", () => {
      if (++attackerClosed === 24) {
        released.resolve(undefined);
      }
    });
    await once(socket, "connect");
    socket.write(frameHeader({ ...header, clientId: "attacker" }));
  }
  await seen.promise;
  await Promise.race([released.promise, Bun.sleep(3000)]);
  await Bun.sleep(10);
  expect(await request(emptyInput(), socketPath, "victim")).toEqual({ exit: 0, output: [] });
  expect(attackerCalls).toBeLessThanOrEqual(fastLimits.maxConnectionsPerClient);
});

test("header-only connections are dropped after the first-input deadline", async () => {
  const full = Promise.withResolvers<undefined>();
  let entered = 0;
  await listen(async ({ stdin }) => {
    if (++entered === 32) {
      full.resolve(undefined);
    }
    await stdin.getReader().read();
    return 0;
  }, fastLimits);
  for (let count = 0; count < 32; count++) {
    const socket = connect();
    await once(socket, "connect");
    socket.write(frameHeader({ ...header, clientId: `h${count.toString()}` }));
  }
  await full.promise;
  await Bun.sleep(fastLimits.firstInputTimeoutMs * 3);
  expect(await request()).toEqual({ exit: 0, output: [] });
});

test("a slow reader that keeps making progress survives the drain deadline", async () => {
  const payload = new Uint8Array(4 * 1024 * 1024);
  const written: Buffer[] = [];
  await listen(
    async ({ stdout }) => {
      stdout(payload);
      for (let index = 0; index < 60; index++) {
        await Bun.sleep(25);
        stdout(new Uint8Array(0));
      }
      return 0;
    },
    { ...fastLimits, drainTimeoutMs: 300 },
  );
  const socket = connect();
  socket.on("error", () => undefined);
  await once(socket, "connect");
  socket.write(frameHeader());
  socket.write(encodeFrame(STDIN_EOF, new Uint8Array()));
  socket.pause();
  const closed = once(socket, "close");
  const deadline = Date.now() + 10000;
  while (!socket.destroyed && !socket.readableEnded && Date.now() < deadline) {
    const chunk = (socket.read(256 * 1024) ?? socket.read()) as Buffer | null;
    if (chunk === null) {
      await Bun.sleep(30);
      continue;
    }
    written.push(chunk);
    await Bun.sleep(30);
  }
  const frames = [...new FrameDecoder().read(Buffer.concat(written))];
  const exit = frames.at(-1);
  expect(exit?.type).toBe(EXIT);
  expect(exit?.payload).toEqual(Uint8Array.of(0));
  expect(
    frames
      .filter((frame) => frame.type === STDOUT)
      .reduce((sum, frame) => sum + frame.payload.length, 0),
  ).toBe(payload.length);
  await closed;
});

test("the backpressure cap drops a connection whose backlog exceeds the limit", async () => {
  // The cap counts bytes the relay still holds in its own outbox —
  // output socket.write() reported as not yet accepted by the kernel —
  // so it trips as soon as queued output exceeds the cap regardless of
  // OS send-buffer size or runtime buffering. cap + 64 MiB clears every
  // plausible kernel absorption, and the wait for 'close' is bounded
  // generously rather than assuming a fixed saturation speed; the test
  // timeout must clear that bound.
  const outBytes = 2 * MAX_FRAME_BYTES + 64 * 1024 * 1024;
  await listen(
    ({ stdout }) => {
      stdout(new Uint8Array(outBytes));
      return Promise.resolve(0);
    },
    { ...fastLimits, drainTimeoutMs: 60000, maxPendingOutputBytes: 2 * MAX_FRAME_BYTES },
  );
  const socket = connect();
  await once(socket, "connect");
  socket.write(frameHeader());
  socket.write(encodeFrame(STDIN_EOF, new Uint8Array()));
  socket.pause();
  socket.on("error", () => undefined);
  // A paused socket stops polling its fd's read interest, so a close that
  // surfaces only as EPOLLIN/EPOLLRDHUP — Linux's report of this drop —
  // is invisible until reads resume (kqueue keeps a dead read knote and
  // macOS additionally reports the drop as ECONNRESET, both of which do
  // reach a paused socket and may land during the dwell, so 'close' is
  // armed first). The dwell is only a bound on the relay's synchronous
  // outbox fill, then resume lets the pending close land. Attaching
  // 'data' itself resumes the stream, so it must wait for resume().
  const dropped = new Promise<"closed">((resolve) =>
    socket.once("close", () => {
      resolve("closed");
    }),
  );
  await Bun.sleep(250);
  let received = 0;
  socket.on("data", (bytes: Buffer) => {
    received += bytes.length;
  });
  socket.resume();
  const closed = await Promise.race([dropped, Bun.sleep(20000).then(() => "timeout" as const)]);
  expect(closed).toBe("closed");
  // 'close' alone cannot distinguish the cap's drop from a peer that
  // drained the socket anyway; the byte count proves the connection
  // ended mid-payload — the cap is 2 MiB, so little of the 66 MiB can
  // have arrived.
  expect(received).toBeLessThanOrEqual(8 * MAX_FRAME_BYTES);
}, 30000);

test("a reader that keeps consuming survives output beyond the cap", async () => {
  // The cap bounds output the relay still owns, not cumulative output: a
  // peer that keeps up drains the outbox on 'drain' and survives several
  // times the cap in total output. The sleeps keep production near
  // kernel+reader pace so the live outbox stays below the 2 MiB cap while
  // 8 MiB is sent.
  const chunk = new Uint8Array(4 * 1024);
  const chunks = 2048;
  await listen(
    async ({ stdout }) => {
      for (let index = 0; index < chunks; index++) {
        stdout(chunk);
        if (index % 8 === 7) {
          await Bun.sleep(1);
        }
      }
      return 0;
    },
    { ...fastLimits, drainTimeoutMs: 60000, maxPendingOutputBytes: 2 * MAX_FRAME_BYTES },
  );
  const reply = await requestBytes("reader");
  expect(reply.exit).toBe(0);
  expect(reply.outBytes).toBe(chunks * chunk.length);
});

test("the exit frame lands after output queued behind backpressure", async () => {
  // EXIT goes through the same outbox as STDOUT/STDERR, so a burst bigger
  // than the socket's immediate capacity cannot let it overtake queued
  // frames. The peer pauses to force an outbox backlog, then resumes and
  // must see every payload byte before the exit byte.
  const payload = new Uint8Array(4 * 1024 * 1024);
  await listen(
    ({ stdout }) => {
      stdout(payload);
      return Promise.resolve(7);
    },
    { ...fastLimits, drainTimeoutMs: 60000, maxPendingOutputBytes: 64 * MAX_FRAME_BYTES },
  );
  const socket = connect();
  socket.on("error", () => undefined);
  await once(socket, "connect");
  socket.write(frameHeader());
  socket.write(encodeFrame(STDIN_EOF, new Uint8Array()));
  socket.pause();
  await Bun.sleep(100);
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  socket.resume();
  await once(socket, "close");
  const frames = [...new FrameDecoder().read(Buffer.concat(received))];
  const exit = frames.at(-1);
  expect(exit?.type).toBe(EXIT);
  expect(exit?.payload).toEqual(Uint8Array.of(7));
  expect(
    frames
      .filter((frame) => frame.type === STDOUT)
      .reduce((sum, frame) => sum + frame.payload.length, 0),
  ).toBe(payload.length);
});

test("a finished session whose backlog outlives the post-exit deadline is dropped", async () => {
  // 16 KiB every 50 ms would take about 13 s to drain 4 MiB, so the reader
  // makes progress throughout and the drain watchdog never fires; only the
  // post-exit deadline can end the connection inside the bound.
  const exitLimits = {
    ...fastLimits,
    drainTimeoutMs: 60000,
    postExitDrainMs: 300,
    maxPendingOutputBytes: 64 * MAX_FRAME_BYTES,
  } satisfies Partial<RelayLimits>;
  await listen(({ stdout }) => {
    stdout(new Uint8Array(4 * 1024 * 1024));
    return Promise.resolve(0);
  }, exitLimits);
  const socket = await openPaused();
  const { ended, frames } = await readSlowly(socket, 16 * 1024, 50, 6000);
  expect(ended).toBe(true);
  expect(frames.some((frame) => frame.type === EXIT)).toBe(false);
}, 15000);

test("a reader that drains while the handler runs is not cut by the post-exit deadline", async () => {
  // The reader needs several times the post-exit deadline to drain 2 MiB,
  // but finishes well before the handler returns: the deadline starts at
  // the exit frame, not at the first backlog. The longer endGrace leaves a
  // polling reader time to collect the exit frame after our FIN.
  const payload = new Uint8Array(2 * 1024 * 1024);
  const exitLimits = {
    ...fastLimits,
    drainTimeoutMs: 60000,
    endGraceMs: 2000,
    postExitDrainMs: 200,
    maxPendingOutputBytes: 64 * MAX_FRAME_BYTES,
  } satisfies Partial<RelayLimits>;
  await listen(async ({ stdout }) => {
    stdout(payload);
    await Bun.sleep(2500);
    return 3;
  }, exitLimits);
  const socket = await openPaused();
  const { ended, frames } = await readSlowly(socket, 64 * 1024, 20, 10000);
  expect(ended).toBe(true);
  const exit = frames.at(-1);
  expect(exit?.type).toBe(EXIT);
  expect(exit?.payload).toEqual(Uint8Array.of(3));
  expect(
    frames
      .filter((frame) => frame.type === STDOUT)
      .reduce((sum, frame) => sum + frame.payload.length, 0),
  ).toBe(payload.length);
}, 15000);

test("the lifetime bound ends sessions whose handlers still run and frees their client slots", async () => {
  // Output keeps flowing to a reader that keeps up, so neither the drain
  // watchdog nor the post-exit deadline applies; only the lifetime bound
  // can free the slots before the handlers return.
  const lifetimeLimits = { ...fastLimits, maxConnectionMs: 300 } satisfies Partial<RelayLimits>;
  const slots = fastLimits.maxConnectionsPerClient;
  let calls = 0;
  let stopped = false;
  await listen(async ({ stdin, stdout }) => {
    await new Response(stdin).arrayBuffer();
    if (++calls > slots) {
      return 0;
    }
    stdout(utf8.encode("tick"));
    while (!stopped) {
      await Bun.sleep(20);
      stdout(utf8.encode("."));
    }
    return 0;
  }, lifetimeLimits);
  try {
    const started = Date.now();
    const held = await Promise.all(
      Array.from({ length: slots }, () => requestBytes(header.clientId)),
    );
    expect(Date.now() - started).toBeLessThan(3000);
    for (const reply of held) {
      expect(reply.exit).toBe(69);
      expect(reply.outBytes).toBeGreaterThan(4);
    }
    await Bun.sleep(50);
    expect(await request()).toEqual({ exit: 0, output: [] });
  } finally {
    stopped = true;
  }
});

test("the shared output budget drops the largest backlog of the client holding the most", async () => {
  // solo holds the single largest backlog (4 MiB), but "many" holds the most
  // in total. The first three sessions (10 MiB) fit the 10.5 MiB budget; m3
  // pushes past it. One of m1/m2 (3 MiB each) must be dropped: not solo (the
  // largest connection) and not m3 (whose write crossed the budget). After
  // that drop the rest fits, so every other session completes.
  const budgetLimits = {
    ...fastLimits,
    drainTimeoutMs: 60000,
    maxPendingOutputBytes: 64 * MAX_FRAME_BYTES,
    maxTotalPendingOutputBytes: 10.5 * MAX_FRAME_BYTES,
  } satisfies Partial<RelayLimits>;
  const sizes: Record<string, number> = { solo: 4 * MAX_FRAME_BYTES, many: 3 * MAX_FRAME_BYTES };
  const gate = Promise.withResolvers<undefined>();
  let wrote = Promise.withResolvers<undefined>();
  await listen(async ({ clientId, stdout }) => {
    stdout(new Uint8Array(sizes[clientId] ?? 0));
    wrote.resolve(undefined);
    await gate.promise;
    return 0;
  }, budgetLimits);
  const open = async (clientId: string): Promise<Socket> => {
    wrote = Promise.withResolvers<undefined>();
    const socket = await openPaused(clientId);
    await wrote.promise;
    return socket;
  };
  const opened = [];
  for (const clientId of ["solo", "many", "many", "many"]) {
    opened.push(await open(clientId));
  }
  gate.resolve(undefined);
  const outcome = (await Promise.all(opened.map(readToClose))).map((frames) =>
    frames.at(-1)?.type === EXIT
      ? frames
          .filter((frame) => frame.type === STDOUT)
          .reduce((sum, frame) => sum + frame.payload.length, 0)
      : "dropped",
  );
  const [solo, m1, m2, m3] = outcome;
  expect(solo).toBe(4 * MAX_FRAME_BYTES);
  expect([m1, m2].toSorted()).toEqual([3 * MAX_FRAME_BYTES, "dropped"]);
  expect(m3).toBe(3 * MAX_FRAME_BYTES);
}, 20000);

test("uses a 0700 directory and 0600 socket and unlinks on idempotent close", async () => {
  const started = await listen();
  expect(lstatSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
  expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
  const closing = started.close();
  expect(started.close()).toBe(closing);
  await closing;
  expect(lstatSync(socketPath, { throwIfNoEntry: false })).toBeUndefined();
});

test("refuses a group-writable run directory without changing it", async () => {
  const run = dirname(socketPath);
  mkdirSync(run);
  chmodSync(run, 0o770);
  expect(await listen().catch((error: unknown) => error)).toMatchObject({
    message: "Data-plane relay requires a private directory owned by the agent",
  });
  expect(lstatSync(run).mode & 0o777).toBe(0o770);
});

test("refuses a symlinked run directory", async () => {
  symlinkSync(dir, dirname(socketPath));
  expect(await listen().catch((error: unknown) => error)).toMatchObject({
    message: "Data-plane relay requires a private directory owned by the agent",
  });
  expect(lstatSync(join(dir, "dp.sock"), { throwIfNoEntry: false })).toBeUndefined();
});

test("refuses a missing root without creating it", async () => {
  rmSync(root, { recursive: true });
  expect(await listen().catch((error: unknown) => error)).toBeInstanceOf(Error);
  expect(lstatSync(root, { throwIfNoEntry: false })).toBeUndefined();
});

test("refuses a regular file at the socket path on both sides", async () => {
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  writeFileSync(socketPath, "keep");
  expect(await listen().catch((error: unknown) => error)).toMatchObject({
    message: "Data-plane relay path is occupied",
  });
  expect(lstatSync(socketPath).isFile()).toBe(true);
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test("leaves a live relay in place during a second start", async () => {
  await listen();
  const result = await startDataPlaneRelay({ socketPath, handle: () => Promise.resolve(42) }).catch(
    (error: unknown) => error,
  );
  expect(result).toMatchObject({ message: "Data-plane relay is already listening" });
  expect(await request()).toEqual({ exit: 0, output: [] });
});

test("rejects paths over 100 UTF-8 bytes on both sides", async () => {
  socketPath = dataPlaneSocketPath(join(root, "é".repeat(48)));
  expect(await listen().catch((error: unknown) => error)).toMatchObject({
    message: "Data-plane relay socket path is too long",
  });
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
});

test("replaces a stale socket after probing it", async () => {
  const server = await listenRaw((socket) => socket.destroy());
  const saved = join(dirname(socketPath), "old.sock");
  renameSync(socketPath, saved);
  await closeServer(server);
  renameSync(saved, socketPath);
  expect(lstatSync(socketPath).isSocket()).toBe(true);
  await listen();
  expect(await request()).toEqual({ exit: 0, output: [] });
});

const errors = [
  ["header", { code: "reject", message: "Invalid request header", sshExit: 65 }],
  ["lease", { code: "lease_invalid", message: "Invalid lease", sshExit: 65 }],
  ["backend", { code: "unavailable", message: "Backend unavailable", sshExit: 69 }],
  ["disabled", { code: "unavailable", message: "Sandbox disabled", sshExit: 69 }],
] as const satisfies readonly (readonly [Parameters<typeof relayError>[0], DataPlaneError])[];

test.each(errors)("matches Cell's wire encoding for %s refusals", (key, error) => {
  const { line, sshExit } = encodeDataPlaneError(error);
  expect(relayError(key)).toEqual({ line, exit: sshExit });
});

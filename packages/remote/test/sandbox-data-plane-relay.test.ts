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
import { startDataPlaneRelay } from "../src/sandbox/data-plane-relay-server.js";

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

async function listen(handle: Handle = () => Promise.resolve(0)): Promise<Relay> {
  relay = await startDataPlaneRelay({ socketPath, handle });
  return relay;
}

async function request(
  stdin = emptyInput(),
  path = socketPath,
): Promise<{ exit: number; output: string[] }> {
  const output: string[] = [];
  const exit = await relayDataPlane({
    socketPath: path,
    clientId: header.clientId,
    originalCommand: header.originalCommand,
    stdin,
    writeOut: (bytes) => output.push(`out:${Buffer.from(bytes).toString()}`),
    writeErr: (bytes) => output.push(`err:${Buffer.from(bytes).toString()}`),
  });
  return { exit, output };
}

function connect(): Socket {
  const socket = createConnection(socketPath);
  sockets.push(socket);
  return socket;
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
    socket.write(frameHeader());
  }
  await full.promise;
  expect(await request()).toEqual({ exit: 69, output: [`err:${unavailable}`] });
  expect(calls).toBe(32);
});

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

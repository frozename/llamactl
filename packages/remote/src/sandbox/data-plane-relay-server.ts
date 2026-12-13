import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";

import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "../safe-fs.js";
import {
  encodeFrame,
  EXIT,
  type Frame,
  FrameDecoder,
  HEADER,
  MAX_FRAME_BYTES,
  MAX_SOCKET_PATH_BYTES,
  type RelayHeader,
  RelayHeaderSchema,
  STDERR,
  STDIN,
  STDIN_EOF,
  STDOUT,
} from "./data-plane-relay-frames.js";

interface RelayRequest {
  clientId: string;
  originalCommand: string;
  stdin: ReadableStream<Uint8Array>;
  stdout: (bytes: Uint8Array) => void;
  stderr: (bytes: Uint8Array) => void;
}

type Handle = (request: RelayRequest) => Promise<number>;
const maxConnections = 32;
const headerTimeoutMs = 5000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function ensurePrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Data-plane relay requires a private directory owned by the agent");
  }
}

function probeRelay(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(headerTimeoutMs);
    socket.once("timeout", () => socket.destroy(new Error("Data-plane relay probe timed out")));
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}

interface PathIdentity {
  dev: number;
  ino: number;
}

function unlinkSocket(path: string, identity: PathIdentity): void {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current?.isSocket() && current.dev === identity.dev && current.ino === identity.ino) {
    unlinkSync(path);
  }
}

async function removeStaleSocket(path: string): Promise<void> {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) {
    return;
  }
  if (!info.isSocket()) {
    throw new Error("Data-plane relay path is occupied");
  }
  try {
    await probeRelay(path);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ECONNREFUSED" && code !== "ENOENT") {
      throw error;
    }
    unlinkSocket(path, info);
    return;
  }
  throw new Error("Data-plane relay is already listening");
}

class RelayConnection {
  private readonly decoder = new FrameDecoder();
  private readonly stdin: ReadableStream<Uint8Array>;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private pending: Generator<Frame> | undefined;
  private header: RelayHeader | undefined;
  private stdinEof = false;
  private started = false;
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(
    private readonly socket: Socket,
    private readonly handle: Handle,
  ) {
    this.stdin = new ReadableStream<Uint8Array>(
      {
        start: (controller): void => {
          this.controller = controller;
        },
        pull: (): void => {
          this.drain();
        },
        cancel: (): void => {
          this.controller = undefined;
          this.drain();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: MAX_FRAME_BYTES }),
    );
    this.deadline = setTimeout(() => socket.destroy(), headerTimeoutMs);
    socket.on("data", (chunk: Buffer) => {
      this.pending = this.decoder.read(chunk);
      this.drain();
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(this.deadline);
      this.pending = undefined;
      this.controller?.error(new Error("Data-plane relay disconnected"));
    });
  }

  private drain(): void {
    if (this.socket.destroyed) {
      return;
    }
    try {
      this.readPending();
      if (!this.started && this.header !== undefined) {
        this.started = true;
        void this.reply(this.header);
      }
    } catch {
      this.socket.destroy();
    }
  }

  private readPending(): void {
    while (this.pending !== undefined) {
      if ((this.controller?.desiredSize ?? 1) <= 0) {
        this.socket.pause();
        return;
      }
      const next = this.pending.next();
      if (next.done) {
        this.pending = undefined;
        break;
      }
      this.receive(next.value);
    }
    this.socket.resume();
  }

  private receive({ type, payload }: Frame): void {
    if (this.header === undefined) {
      if (type !== HEADER) {
        throw new Error("Missing data-plane relay header");
      }
      const decoded: unknown = JSON.parse(utf8.decode(payload));
      this.header = RelayHeaderSchema.parse(decoded);
      clearTimeout(this.deadline);
      return;
    }
    if (this.stdinEof || (type !== STDIN && type !== STDIN_EOF)) {
      throw new Error("Unexpected data-plane relay frame");
    }
    if (type === STDIN_EOF) {
      this.stdinEof = true;
      this.controller?.close();
      this.controller = undefined;
    } else if (payload.length !== 0) {
      this.controller?.enqueue(payload);
    }
  }

  private write(type: typeof STDOUT | typeof STDERR, bytes: Uint8Array): void {
    try {
      for (
        let offset = 0;
        offset < bytes.length && !this.socket.destroyed;
        offset += MAX_FRAME_BYTES
      ) {
        this.socket.write(encodeFrame(type, bytes.subarray(offset, offset + MAX_FRAME_BYTES)));
      }
    } catch {
      this.socket.destroy();
    }
  }

  private async reply({ clientId, originalCommand }: RelayHeader): Promise<void> {
    try {
      const code = await this.handle({
        clientId,
        originalCommand,
        stdin: this.stdin,
        stdout: (bytes) => {
          this.write(STDOUT, bytes);
        },
        stderr: (bytes) => {
          this.write(STDERR, bytes);
        },
      });
      if (!Number.isInteger(code) || code < 0 || code > 255) {
        throw new Error("Invalid data-plane handler exit code");
      }
      if (!this.socket.destroyed) {
        this.socket.end(encodeFrame(EXIT, Uint8Array.of(code)));
      }
    } catch {
      this.socket.destroy();
    }
  }
}

export async function startDataPlaneRelay({
  socketPath,
  handle,
}: {
  socketPath: string;
  handle: Handle;
}): Promise<{ close(): Promise<void> }> {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error("Data-plane relay socket path is too long");
  }
  ensurePrivateDirectory(dirname(socketPath));
  await removeStaleSocket(socketPath);

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    new RelayConnection(socket, handle);
  });
  const listening = once(server, "listening");
  server.listen(socketPath);
  await listening;

  let identity: PathIdentity | undefined;
  let closing: Promise<void> | undefined;
  async function stop(): Promise<void> {
    try {
      const stopped = new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      for (const socket of sockets) {
        socket.destroy();
      }
      await stopped;
      if (identity !== undefined) {
        unlinkSocket(socketPath, identity);
      }
    } catch {
      // The listener must never prevent the service from closing.
    }
  }
  const close = (): Promise<void> => (closing ??= stop());
  try {
    identity = lstatSync(socketPath);
    chmodSync(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}

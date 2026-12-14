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

export interface RelayLimits {
  firstInputTimeoutMs: number;
  drainTimeoutMs: number;
  endGraceMs: number;
  maxPendingOutputBytes: number;
  maxConnectionsPerClient: number;
}

const maxConnections = 32;
const headerTimeoutMs = 5000;
const defaultLimits: RelayLimits = {
  firstInputTimeoutMs: headerTimeoutMs,
  drainTimeoutMs: 30000,
  endGraceMs: 5000,
  // Sits above the largest sandbox output limit (16 MiB) plus framing;
  // liveness is enforced by the drain deadline, not by this cap.
  maxPendingOutputBytes: 18 * 1024 * 1024,
  maxConnectionsPerClient: 8,
};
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
  private admittedClientId: string | undefined;
  private readonly outbox: Uint8Array[] = [];
  private outboxBytes = 0;
  private outboxBlocked = false;
  private endRequested = false;
  private acceptedBytes = 0;
  private progressBaseline = 0;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private firstInputDeadline: ReturnType<typeof setTimeout> | undefined;
  private drainWatchdog: ReturnType<typeof setTimeout> | undefined;
  private endGrace: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly handle: Handle,
    private readonly limits: RelayLimits,
    private readonly admit: (clientId: string) => boolean,
    private readonly release: (clientId: string) => void,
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
    socket.on("drain", () => {
      if (this.drainWatchdog !== undefined) {
        clearTimeout(this.drainWatchdog);
        this.drainWatchdog = undefined;
      }
      this.outboxBlocked = false;
      this.flushOutbox();
      this.trackPendingOutput();
    });
    socket.once("finish", () => {
      this.endGrace = setTimeout(() => socket.destroy(), limits.endGraceMs);
    });
    socket.once("close", () => {
      clearTimeout(this.deadline);
      clearTimeout(this.firstInputDeadline);
      clearTimeout(this.drainWatchdog);
      clearTimeout(this.endGrace);
      if (this.admittedClientId !== undefined) {
        const clientId = this.admittedClientId;
        this.admittedClientId = undefined;
        this.release(clientId);
      }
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
      if (!this.admit(this.header.clientId)) {
        throw new Error("Data-plane relay per-client connection limit reached");
      }
      this.admittedClientId = this.header.clientId;
      this.firstInputDeadline = setTimeout(
        () => this.socket.destroy(),
        this.limits.firstInputTimeoutMs,
      );
      return;
    }
    if (this.stdinEof || (type !== STDIN && type !== STDIN_EOF)) {
      throw new Error("Unexpected data-plane relay frame");
    }
    if (this.firstInputDeadline !== undefined) {
      clearTimeout(this.firstInputDeadline);
      this.firstInputDeadline = undefined;
    }
    if (type === STDIN_EOF) {
      this.stdinEof = true;
      this.controller?.close();
      this.controller = undefined;
    } else if (payload.length !== 0) {
      this.controller?.enqueue(payload);
    }
  }

  // Pending output the relay itself still holds: outbox frames it has not
  // handed to socket.write() (or not fully, when Bun reports a short count).
  // The cap counts only these bytes — kernel send-buffer size, autotuning
  // and runtime-internal buffering decide when write() starts refusing,
  // but once it does, every further byte lands here identically on every
  // OS. A peer that keeps consuming drains the outbox on every 'drain', so
  // the cap bounds stall size, not total throughput.
  private trackPendingOutput(): void {
    if (
      this.socket.destroyed ||
      this.drainWatchdog !== undefined ||
      (this.outboxBytes === 0 && this.socket.writableLength === 0)
    ) {
      return;
    }
    this.armDrainWatchdog();
  }

  private armDrainWatchdog(): void {
    // Progress is measured in bytes socket.write() has accepted from the
    // relay, so frames queued while the watchdog is armed cannot mask a
    // dead peer.
    this.progressBaseline = this.acceptedBytes;
    this.drainWatchdog = setTimeout(() => {
      this.drainWatchdog = undefined;
      if (this.socket.destroyed || (this.outboxBytes === 0 && this.socket.writableLength === 0)) {
        return;
      }
      if (this.acceptedBytes > this.progressBaseline) {
        this.armDrainWatchdog();
        return;
      }
      this.socket.destroy();
    }, this.limits.drainTimeoutMs);
  }

  private flushOutbox(): void {
    while (!this.outboxBlocked && !this.socket.destroyed) {
      const frame = this.outbox.shift();
      if (frame === undefined) {
        break;
      }
      this.outboxBytes -= frame.length;
      try {
        // `false` means the socket accepted the frame but wants no more
        // until 'drain'; a short count means only that many bytes were
        // taken and the tail still belongs to the relay.
        const result = this.socket.write(frame) as unknown as boolean | number;
        if (result === false) {
          this.acceptedBytes += frame.length;
          this.outboxBlocked = true;
          break;
        }
        if (typeof result === "number" && result < frame.length) {
          this.acceptedBytes += result;
          const rest = frame.subarray(result);
          this.outbox.unshift(rest);
          this.outboxBytes += rest.length;
          this.outboxBlocked = true;
          break;
        }
        this.acceptedBytes += frame.length;
      } catch {
        this.socket.destroy();
        return;
      }
    }
    if (this.outboxBytes > this.limits.maxPendingOutputBytes) {
      this.socket.destroy();
      return;
    }
    if (
      this.endRequested &&
      this.outbox.length === 0 &&
      !this.socket.destroyed &&
      !this.socket.writableEnded
    ) {
      this.socket.end();
    }
  }

  private write(type: typeof STDOUT | typeof STDERR, bytes: Uint8Array): void {
    try {
      for (
        let offset = 0;
        offset < bytes.length && !this.socket.destroyed;
        offset += MAX_FRAME_BYTES
      ) {
        const frame = encodeFrame(type, bytes.subarray(offset, offset + MAX_FRAME_BYTES));
        this.outbox.push(frame);
        this.outboxBytes += frame.length;
        this.flushOutbox();
      }
      this.trackPendingOutput();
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
        // The EXIT frame goes through the outbox so it cannot overtake
        // stdout/stderr frames still queued behind backpressure.
        const frame = encodeFrame(EXIT, Uint8Array.of(code));
        this.outbox.push(frame);
        this.outboxBytes += frame.length;
        this.endRequested = true;
        this.flushOutbox();
        this.trackPendingOutput();
      }
    } catch {
      this.socket.destroy();
    }
  }
}

export async function startDataPlaneRelay({
  socketPath,
  handle,
  limits,
}: {
  socketPath: string;
  handle: Handle;
  limits?: Partial<RelayLimits>;
}): Promise<{ close(): Promise<void> }> {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error("Data-plane relay socket path is too long");
  }
  ensurePrivateDirectory(dirname(socketPath));
  await removeStaleSocket(socketPath);

  const resolved: RelayLimits = { ...defaultLimits, ...limits };
  const admitted = new Map<string, number>();
  const admit = (clientId: string): boolean => {
    const live = admitted.get(clientId) ?? 0;
    if (live >= resolved.maxConnectionsPerClient) {
      return false;
    }
    admitted.set(clientId, live + 1);
    return true;
  };
  const release = (clientId: string): void => {
    const live = (admitted.get(clientId) ?? 0) - 1;
    if (live <= 0) {
      admitted.delete(clientId);
    } else {
      admitted.set(clientId, live);
    }
  };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    new RelayConnection(socket, handle, resolved, admit, release);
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

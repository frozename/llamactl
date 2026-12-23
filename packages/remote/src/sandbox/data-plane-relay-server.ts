// Relay server for the sandbox data plane. The listener is Bun.listen's
// native unix socket, not node:net, because the output cap must measure
// bytes the relay still owns. Bun's socket.write() is unbuffered: it
// returns the byte count sendto(2) accepted and never retries the rest
// internally, so "queued in the outbox" === "not yet accepted by the
// kernel" identically on every OS. The node:net compatibility Socket
// buffers between write() and the kernel on Linux — write() keeps
// returning true and writableLength stays ~0 for a peer that never
// reads — which made any cap derived from those values unenforceable.

import { createConnection } from "node:net";
import { dirname } from "node:path";

import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "../safe-fs.js";
import { sandboxClasses } from "./catalogue.js";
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
  postExitDrainMs: number;
  maxConnectionMs: number;
  maxPendingOutputBytes: number;
  maxTotalPendingOutputBytes: number;
  maxConnectionsPerClient: number;
}

// Output every connection still holds, summed across the relay so the
// total stays under maxTotalPendingOutputBytes (see createOutputBudget).
interface OutputBudget {
  change(bytes: number): void;
  enforce(): void;
}

const maxConnections = 32;
const headerTimeoutMs = 5000;
const endGraceMs = 5000;
// Once the handler has returned the session produces nothing more, so its
// backlog (at most maxPendingOutputBytes) must drain inside this window
// however steadily the peer reads; a full 18 MiB outbox needs about
// 300 KiB/s.
const postExitDrainMs = 60000;
// A connection only serves a lease that already exists, and no lease
// outlives its class's maxTtlS, so a connection never has a reason to run
// longer than the longest lease plus the post-exit tail. Lease expiry aborts
// the handler; this bound covers whatever keeps the connection open anyway.
const longestLeaseMs = Math.max(...sandboxClasses.map(({ maxTtlS }) => maxTtlS)) * 1000;
const defaultLimits: RelayLimits = {
  firstInputTimeoutMs: headerTimeoutMs,
  drainTimeoutMs: 30000,
  endGraceMs,
  postExitDrainMs,
  maxConnectionMs: longestLeaseMs + postExitDrainMs + endGraceMs,
  // Sits above the largest sandbox output limit (16 MiB) plus framing;
  // liveness is enforced by the drain, post-exit and lifetime deadlines,
  // not by this cap.
  maxPendingOutputBytes: 18 * 1024 * 1024,
  // 32 connections at the per-connection cap would hold 576 MiB of agent
  // heap; the shared budget keeps the total to a fraction of that.
  maxTotalPendingOutputBytes: 128 * 1024 * 1024,
  maxConnectionsPerClient: 8,
};
const utf8 = new TextDecoder("utf-8", { fatal: true });

type RelaySocket = Bun.Socket<RelayConnection | undefined>;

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
  private endSent = false;
  private closed = false;
  private cleanedUp = false;
  private acceptedBytes = 0;
  private progressBaseline = 0;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly lifetime: ReturnType<typeof setTimeout>;
  private firstInputDeadline: ReturnType<typeof setTimeout> | undefined;
  private drainWatchdog: ReturnType<typeof setTimeout> | undefined;
  private postExitDeadline: ReturnType<typeof setTimeout> | undefined;
  private endGrace: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly socket: RelaySocket,
    private readonly handle: Handle,
    private readonly limits: RelayLimits,
    private readonly admit: (clientId: string) => boolean,
    private readonly release: (clientId: string) => void,
    private readonly budget: OutputBudget,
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
    this.deadline = setTimeout(() => {
      this.terminate();
    }, headerTimeoutMs);
    this.lifetime = setTimeout(() => {
      this.terminate();
    }, limits.maxConnectionMs);
  }

  get clientId(): string | undefined {
    return this.admittedClientId;
  }

  get pendingOutputBytes(): number {
    return this.outboxBytes;
  }

  onData(chunk: Uint8Array): void {
    if (this.closed) {
      return;
    }
    this.pending = this.decoder.read(chunk);
    this.drain();
  }

  onSocketDrain(): void {
    if (this.drainWatchdog !== undefined) {
      clearTimeout(this.drainWatchdog);
      this.drainWatchdog = undefined;
    }
    this.outboxBlocked = false;
    this.flushOutbox();
    this.trackPendingOutput();
  }

  onError(): void {
    this.terminate();
  }

  onPeerEnd(): void {
    // The peer closed its write side; finish ours gracefully — flush
    // whatever output is still queued, then FIN (bounded by endGrace).
    this.endRequested = true;
    this.flushOutbox();
  }

  onClose(): void {
    this.closed = true;
    if (this.cleanedUp) {
      return;
    }
    this.cleanedUp = true;
    clearTimeout(this.deadline);
    clearTimeout(this.lifetime);
    clearTimeout(this.firstInputDeadline);
    clearTimeout(this.drainWatchdog);
    clearTimeout(this.postExitDeadline);
    clearTimeout(this.endGrace);
    this.discardOutbox();
    if (this.admittedClientId !== undefined) {
      const clientId = this.admittedClientId;
      this.admittedClientId = undefined;
      this.release(clientId);
    }
    this.pending = undefined;
    this.controller?.error(new Error("Data-plane relay disconnected"));
  }

  terminate(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.discardOutbox();
    this.socket.terminate();
  }

  private discardOutbox(): void {
    this.budget.change(-this.outboxBytes);
    this.outbox.length = 0;
    this.outboxBytes = 0;
  }

  private queue(frame: Uint8Array): void {
    this.outbox.push(frame);
    this.outboxBytes += frame.length;
    this.budget.change(frame.length);
  }

  private drain(): void {
    if (this.closed) {
      return;
    }
    try {
      this.readPending();
      if (!this.started && this.header !== undefined) {
        this.started = true;
        void this.reply(this.header);
      }
    } catch {
      this.terminate();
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
      this.firstInputDeadline = setTimeout(() => {
        this.terminate();
      }, this.limits.firstInputTimeoutMs);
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

  // Pending output the relay itself still holds: outbox bytes that
  // socket.write() has not fully handed to the kernel. Bun's write() is
  // unbuffered and reports the accepted byte count, so outboxBytes is
  // exactly the backlog the relay owns on every OS — the cap and the
  // drain deadline can both measure it directly. A peer that keeps
  // consuming drains the outbox on every socket 'drain', so the cap
  // bounds stall size, not total throughput.
  private trackPendingOutput(): void {
    if (this.closed || this.drainWatchdog !== undefined || this.outboxBytes === 0) {
      return;
    }
    this.armDrainWatchdog();
  }

  private armDrainWatchdog(): void {
    // Progress is measured in bytes the kernel has accepted via
    // socket.write(), so frames queued while the watchdog is armed
    // cannot mask a dead peer.
    this.progressBaseline = this.acceptedBytes;
    this.drainWatchdog = setTimeout(() => {
      this.drainWatchdog = undefined;
      if (this.closed || this.outboxBytes === 0) {
        return;
      }
      if (this.acceptedBytes > this.progressBaseline) {
        this.armDrainWatchdog();
        return;
      }
      this.terminate();
    }, this.limits.drainTimeoutMs);
  }

  private flushOutbox(): void {
    while (!this.outboxBlocked && !this.closed) {
      if (!this.flushHeadFrame()) {
        break;
      }
    }
    if (this.outboxBytes > this.limits.maxPendingOutputBytes) {
      this.terminate();
      return;
    }
    this.budget.enforce();
    this.maybeEnd();
  }

  // Returns true while frames remain writable: false means the outbox is
  // empty, the socket refused the tail of the head frame (blocked until
  // 'drain'), or the socket is gone.
  private flushHeadFrame(): boolean {
    const frame = this.outbox[0];
    if (frame === undefined) {
      return false;
    }
    let written: number;
    try {
      written = this.socket.write(frame);
    } catch {
      this.terminate();
      return false;
    }
    if (written < 0) {
      this.terminate();
      return false;
    }
    this.acceptedBytes += written;
    this.outboxBytes -= written;
    this.budget.change(-written);
    if (written < frame.length) {
      this.outbox[0] = frame.subarray(written);
      this.outboxBlocked = true;
      return false;
    }
    this.outbox.shift();
    return true;
  }

  private maybeEnd(): void {
    if (!this.endRequested || this.outbox.length !== 0 || this.closed || this.endSent) {
      return;
    }
    this.endSent = true;
    clearTimeout(this.postExitDeadline);
    try {
      // shutdown(SHUT_WR), not socket.end(): end() tears the socket down
      // immediately, which can discard data still queued for a peer that
      // is draining slowly (it surfaces as ECONNRESET). shutdown keeps
      // the fd alive so the FIN is delivered after every accepted byte.
      this.socket.shutdown(true);
    } catch {
      this.terminate();
      return;
    }
    // Give the peer a grace period to read the tail and close before
    // tearing the socket down — a peer's FIN is not proof it finished
    // reading, so the fd must outlive it by endGraceMs.
    this.endGrace = setTimeout(() => {
      this.terminate();
    }, this.limits.endGraceMs);
  }

  private write(type: typeof STDOUT | typeof STDERR, bytes: Uint8Array): void {
    try {
      for (let offset = 0; offset < bytes.length && !this.closed; offset += MAX_FRAME_BYTES) {
        this.queue(encodeFrame(type, bytes.subarray(offset, offset + MAX_FRAME_BYTES)));
        this.flushOutbox();
      }
      this.trackPendingOutput();
    } catch {
      this.terminate();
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
      if (!this.closed) {
        // The EXIT frame goes through the outbox so it cannot overtake
        // stdout/stderr frames still queued behind backpressure.
        this.queue(encodeFrame(EXIT, Uint8Array.of(code)));
        this.endRequested = true;
        // The drain watchdog only needs some progress per window, so on its
        // own a slowly read backlog could hold the slot long after the
        // handler is done. Armed before the flush so an outbox that empties
        // at once hands straight over to endGrace.
        this.postExitDeadline = setTimeout(() => {
          this.terminate();
        }, this.limits.postExitDrainMs);
        this.flushOutbox();
        this.trackPendingOutput();
      }
    } catch {
      this.terminate();
    }
  }
}

// Over budget, the client holding the most output pays: its largest
// backlog is dropped, so another client's write crossing the line does not
// cost that client its session.
function largestBacklog(sockets: ReadonlySet<RelaySocket>): RelayConnection | undefined {
  const held = new Map<string, number>();
  for (const { data } of sockets) {
    if (data?.clientId !== undefined) {
      held.set(data.clientId, (held.get(data.clientId) ?? 0) + data.pendingOutputBytes);
    }
  }
  let client: string | undefined;
  let most = 0;
  for (const [id, bytes] of held) {
    if (bytes > most) {
      client = id;
      most = bytes;
    }
  }
  if (client === undefined) {
    return undefined;
  }
  let largest: RelayConnection | undefined;
  for (const { data } of sockets) {
    if (data?.clientId === client && data.pendingOutputBytes > (largest?.pendingOutputBytes ?? 0)) {
      largest = data;
    }
  }
  return largest;
}

function createOutputBudget(sockets: ReadonlySet<RelaySocket>, limit: number): OutputBudget {
  let pending = 0;
  return {
    change(bytes): void {
      pending += bytes;
    },
    enforce(): void {
      while (pending > limit) {
        const largest = largestBacklog(sockets);
        if (largest === undefined) {
          return;
        }
        largest.terminate();
      }
    },
  };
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
  const sockets = new Set<RelaySocket>();
  const budget = createOutputBudget(sockets, resolved.maxTotalPendingOutputBytes);
  let notifyDrained: (() => void) | undefined;
  const finish = (socket: RelaySocket): void => {
    socket.data?.onClose();
    sockets.delete(socket);
    if (sockets.size === 0) {
      notifyDrained?.();
    }
  };
  const listener = Bun.listen<RelayConnection | undefined>({
    unix: socketPath,
    // Peer FIN must not auto-close the socket: a peer that FINs may still
    // be draining its read queue, and closing our fd while data is queued
    // for it discards the tail as ECONNRESET. Peer-end and our own FIN are
    // handled explicitly through onPeerEnd/shutdown + the endGrace bound.
    allowHalfOpen: true,
    socket: {
      open(socket): void {
        if (sockets.size >= maxConnections) {
          socket.terminate();
          return;
        }
        sockets.add(socket);
        socket.data = new RelayConnection(socket, handle, resolved, admit, release, budget);
      },
      data(socket, chunk): void {
        socket.data?.onData(chunk);
      },
      drain(socket): void {
        socket.data?.onSocketDrain();
      },
      end(socket): void {
        socket.data?.onPeerEnd();
      },
      close(socket): void {
        finish(socket);
      },
      error(socket): void {
        socket.data?.onError();
        finish(socket);
      },
    },
  });

  let identity: PathIdentity | undefined;
  let closing: Promise<void> | undefined;
  async function stop(): Promise<void> {
    try {
      listener.stop();
      for (const socket of [...sockets]) {
        socket.terminate();
      }
      if (sockets.size !== 0) {
        // terminate() reports through the socket's close handler, which
        // is delivered on a later tick; bound the wait so a wedged
        // socket can never stall service shutdown.
        await new Promise<void>((resolve) => {
          const guard = setTimeout(resolve, 2000);
          notifyDrained = (): void => {
            clearTimeout(guard);
            resolve();
          };
        });
        notifyDrained = undefined;
      }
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

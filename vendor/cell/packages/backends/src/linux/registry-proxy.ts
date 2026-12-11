import type { Socket } from "node:net";

import { Buffer } from "node:buffer";
import { connect, createServer } from "node:net";

import { registryProxyPlan } from "./registry-proxy-request.js";

export interface RegistryProxyOptions {
  readonly socketPath: string;
  readonly origins: readonly string[];
  readonly maxConnections?: number;
  readonly headTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

export interface RegistryProxyStats {
  readonly allowed: number;
  readonly denied: number;
  readonly upstreamFailures: number;
  readonly internalErrors: number;
}

export interface RegistryProxy {
  readonly socketPath: string;
  stats(): RegistryProxyStats;
  stop(): Promise<void>;
}

type Counters = { -readonly [Key in keyof RegistryProxyStats]: number };
type Forward = Extract<ReturnType<typeof registryProxyPlan>, { status: 200 }>;
type FailureStatus = keyof typeof failureReasons;
const failureReasons = {
  400: "Bad Request",
  403: "Forbidden",
  405: "Method Not Allowed",
  408: "Request Timeout",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};
const maxHead = 8 * 1024;
const delimiter = "\r\n\r\n";

function refuse(client: Socket, status: FailureStatus, counters: Counters): void {
  counters.denied += 1;
  client.end(
    "HTTP/1.1 " +
      String(status) +
      " " +
      failureReasons[status] +
      "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
  );
  client.destroySoon();
}

class Connections {
  private readonly sockets = new Map<Socket, Promise<void>>();

  track(socket: Socket): void {
    this.sockets.set(
      socket,
      new Promise((resolve) => {
        socket.once("close", () => {
          this.sockets.delete(socket);
          resolve();
        });
      }),
    );
  }

  async stop(): Promise<void> {
    const pending = [...this.sockets.values()];
    for (const socket of this.sockets.keys()) socket.destroy();
    await Promise.all(pending);
  }
}

class ProxyConnections {
  private readonly options: RegistryProxyOptions;
  private readonly origins: ReadonlySet<string>;
  private readonly sockets = new Connections();
  private readonly counters: Counters = {
    allowed: 0,
    denied: 0,
    upstreamFailures: 0,
    internalErrors: 0,
  };
  private clients = 0;
  private stopping = false;

  constructor(options: RegistryProxyOptions) {
    this.options = options;
    this.origins = new Set(options.origins);
  }

  accept(client: Socket): void {
    this.sockets.track(client);
    client.on("error", () => client.destroy());
    if (this.clients >= (this.options.maxConnections ?? 128)) {
      refuse(client, 503, this.counters);
      return;
    }
    this.clients += 1;
    client.once("close", () => {
      this.clients -= 1;
    });
    this.readHead(client);
  }

  stats(): RegistryProxyStats {
    return { ...this.counters };
  }

  stop(): Promise<void> {
    this.stopping = true;
    return this.sockets.stop();
  }

  internalError(): void {
    this.counters.internalErrors += 1;
  }

  private readHead(client: Socket): void {
    let head = Buffer.alloc(0);
    let reading = true;
    const detach = (): void => {
      reading = false;
      clearTimeout(timer);
      client.off("data", read);
      client.pause();
    };
    const fail = (status: FailureStatus): void => {
      detach();
      if (!this.stopping && !client.destroyed) refuse(client, status, this.counters);
    };
    const read = (chunk: Buffer): void => {
      const keep = Math.min(chunk.length, maxHead - head.length + delimiter.length);
      const next = Buffer.concat([head, chunk.subarray(0, keep)]);
      const end = next.indexOf(delimiter);
      if (end < 0 && next.length < maxHead) {
        if (next.includes(0)) fail(400);
        else head = next;
        return;
      }
      if (end < 0 || end + delimiter.length > maxHead) {
        fail(431);
        return;
      }
      detach();
      this.route(
        client,
        next.toString("latin1", 0, end),
        chunk.subarray(end + delimiter.length - head.length),
      );
    };
    const timer = setTimeout(() => {
      fail(408);
    }, this.options.headTimeoutMs ?? 10_000);
    client.on("data", read);
    client.once("end", () => {
      if (reading) fail(400);
    });
    client.once("close", () => {
      clearTimeout(timer);
    });
  }

  private route(client: Socket, head: string, firstBytes: Buffer): void {
    try {
      const plan = registryProxyPlan(head, this.origins);
      if (plan.status !== 200) refuse(client, plan.status, this.counters);
      else this.forward(client, plan, firstBytes);
    } catch {
      this.internalError();
      refuse(client, 500, this.counters);
    }
  }

  private forward(client: Socket, plan: Forward, firstBytes: Buffer): void {
    const upstream = connect({ ...plan.destination, allowHalfOpen: true });
    this.sockets.track(upstream);
    const idle = this.options.idleTimeoutMs ?? 120_000;
    let connected = false;
    let failureSent = false;
    const failed = (): void => {
      if (failureSent || this.stopping || client.destroyed) return;
      failureSent = true;
      this.counters.upstreamFailures += 1;
      refuse(client, 502, this.counters);
      upstream.destroy();
    };
    upstream.setTimeout(this.options.connectTimeoutMs ?? 30_000, failed);
    upstream.on("error", () => {
      this.counters.upstreamFailures += connected && !this.stopping ? 1 : 0;
      if (connected) client.destroy();
      else failed();
    });
    client.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      connected = true;
      this.counters.allowed += 1;
      upstream.off("timeout", failed);
      upstream.setTimeout(idle, () => upstream.destroy());
      client.setTimeout(idle, () => client.destroy());
      upstream.once("close", () => {
        client.destroySoon();
      });
      upstream.pipe(client);
      if (plan.request !== undefined) {
        // A TCP FIN can make an HTTP server abandon a pending response. The
        // request's Connection: close header asks the server to close after it.
        upstream.write(plan.request, "latin1");
        // Only CONNECT is a tunnel. Discard any bytes after the validated HTTP head.
        client.on("data", () => undefined);
        client.resume();
      } else {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(firstBytes);
        client.pipe(upstream);
      }
    });
  }
}

export async function startRegistryProxy(options: RegistryProxyOptions): Promise<RegistryProxy> {
  const connections = new ProxyConnections(options);
  const server = createServer({ allowHalfOpen: true }, (client) => {
    connections.accept(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => {
    connections.internalError();
  });
  let stopped: Promise<void> | undefined;
  return {
    socketPath: options.socketPath,
    stats: () => connections.stats(),
    stop: (): Promise<void> => {
      stopped ??= Promise.all([
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error === undefined) resolve();
            else reject(error);
          });
        }),
        connections.stop(),
      ]).then(() => undefined);
      return stopped;
    },
  };
}

import { randomBytes } from "node:crypto";

import type { RunClientDependencies } from "./client-api.js";
import type { ClientFileSystem } from "./client-filesystem.js";

import { createControl } from "./client-control.js";
import { createLocal } from "./client-local.js";
import { createConnect } from "./client-ssh.js";
import { absolutePath } from "./client-state.js";

export type ClientNode = {
  /** HTTPS tRPC mount point, without a query or procedure name. */
  readonly endpoint: string;
  readonly bearer: string;
  /** SHA256: followed by unpadded standard base64 of the leaf DER SPKI digest. */
  readonly spkiPin: string;
  /** Optional PEM CA for nodes using a private trust root. */
  readonly ca?: string;
};

export type ClientDependencyOptions = Pick<
  RunClientDependencies,
  "writeStdout" | "writeStderr" | "onSigterm" | "deferPolicy"
> & {
  /** Absolute POSIX path using only ASCII letters, digits, underscores, dots, slashes and hyphens.
   * No trailing slash except for the root path. */
  readonly stateDir: string;
  readonly fs: ClientFileSystem;
  readonly nodes: readonly [ClientNode];
  readonly sshBinary: string;
  readonly sshKeyscanBinary?: string;
  /** OpenSSH connection and initial handshake timeout in seconds (default 10). */
  readonly sshConnectTimeoutS?: number;
  /** Seconds of inactivity before an SSH keepalive query (default 15). */
  readonly sshServerAliveIntervalS?: number;
  /** Unanswered SSH keepalive queries before disconnect (default 4). */
  readonly sshServerAliveCountMax?: number;
  /** Whole SSH exchange deadline for non-exec verbs in milliseconds (default 30000). */
  readonly sshExchangeTimeoutMs?: number;
  /** Backstop added to the node's exec timeout in milliseconds (default 60000). */
  readonly sshExecSlackMs?: number;
  /** Control exchange deadline for renew and release in milliseconds (default 30000). */
  readonly controlTimeoutMs?: number;
  /** Control exchange time added to an acquire's waitMs (default 5000). */
  readonly acquireSlackMs?: number;
  readonly identityFile: string;
  readonly gitBinary?: string;
};

export type TransportTiming = Required<
  Pick<
    ClientDependencyOptions,
    | "sshConnectTimeoutS"
    | "sshServerAliveIntervalS"
    | "sshServerAliveCountMax"
    | "sshExchangeTimeoutMs"
    | "sshExecSlackMs"
    | "controlTimeoutMs"
    | "acquireSlackMs"
  >
>;

function transportTiming(options: ClientDependencyOptions): TransportTiming {
  const timing = {
    sshConnectTimeoutS: options.sshConnectTimeoutS ?? 10,
    sshServerAliveIntervalS: options.sshServerAliveIntervalS ?? 15,
    sshServerAliveCountMax: options.sshServerAliveCountMax ?? 4,
    sshExchangeTimeoutMs: options.sshExchangeTimeoutMs ?? 30000,
    sshExecSlackMs: options.sshExecSlackMs ?? 60000,
    controlTimeoutMs: options.controlTimeoutMs ?? 30000,
    acquireSlackMs: options.acquireSlackMs ?? 5000,
  };
  for (const [name, value] of Object.entries(timing)) {
    if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
      throw new TypeError(`${name} must be a positive 32-bit integer`);
    }
  }
  return timing;
}

function validateStateDir(path: string): string {
  if (
    !path.startsWith("/") ||
    /[^A-Za-z0-9_./-]/.test(path) ||
    (path !== "/" && path.endsWith("/"))
  ) {
    throw new TypeError(
      "Invalid stateDir: expected an absolute SSH-safe path without a trailing slash",
    );
  }
  return absolutePath(path);
}

/**
 * Wire runClient to one embedder-selected node. State lives in client.json:
 * { client, repositories: [{ worktree, repoKey, untracked? }], execEnv? }.
 * Repository keys are opaque, worktree paths absolute, and untracked defaults
 * to an empty list of exact paths. execEnv supplies explicit name/value pairs
 * (empty by default) and is never resolved from the host environment.
 * A remote-heavy.disabled entry in stateDir disables the client before source reads.
 */
export function createClientDependencies(options: ClientDependencyOptions): RunClientDependencies {
  const stateDir = validateStateDir(options.stateDir);
  const timing = transportTiming(options);
  return {
    control: createControl({ ...options.nodes[0] }, timing),
    connect: createConnect({
      ...options,
      ...timing,
      stateDir,
      sshBinary: absolutePath(options.sshBinary),
      identityFile: absolutePath(options.identityFile),
    }),
    readLocal: createLocal(options.fs, stateDir, absolutePath(options.gitBinary ?? "/usr/bin/git")),
    disabled: false,
    nowEpochS: () => Math.floor(Date.now() / 1000),
    sleep: (milliseconds) => Bun.sleep(milliseconds),
    randomExecId: () => randomBytes(16).toString("hex"),
    writeStdout: options.writeStdout,
    writeStderr: options.writeStderr,
    onSigterm: options.onSigterm,
    ...(options.deferPolicy === undefined ? {} : { deferPolicy: options.deferPolicy }),
  };
}

import { AcquireRequestSchema, ExecArgsSchema, ListRequestSchema } from "@cell/contract";
import { type ClientFileSystem, type ClientNode, decodeWireJson } from "@cell/sdk";
import { X509Certificate } from "node:crypto";
import { homedir } from "node:os";
import { posix } from "node:path";
import { z } from "zod";

import {
  readPrivateStateFile,
  requirePrivateStateDirectory,
  sandboxFileSystem,
} from "./sandbox-filesystem.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const nodeSchema = z.strictObject({
  endpoint: z.string(),
  spkiPin: z.string().regex(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/),
  ca: z.string().optional(),
  sshBinary: z.string(),
});
const clientSchema = z.object({
  client: AcquireRequestSchema.shape.client,
  repositories: z
    .array(
      z.object({
        worktree: z
          .string()
          .refine((path) => posix.isAbsolute(path) && !/[\\\0\uD800-\uDFFF]/u.test(path)),
        repoKey: AcquireRequestSchema.shape.requirements.shape.repoKey.unwrap(),
        untracked: z.array(z.string()).optional(),
      }),
    )
    .refine(
      (entries) =>
        new Set(entries.map(({ worktree }) => posix.resolve(worktree))).size === entries.length,
    ),
  execEnv: ExecArgsSchema.shape.env.optional(),
});
export function sandboxStateDir(): string {
  const home = homedir();
  if (!posix.isAbsolute(home) || posix.normalize(home) !== home) {
    throw new Error("Sandbox home must be canonical and absolute");
  }
  return posix.join(home, ".config/llamactl/sandbox");
}

export const stateFileSystem: ClientFileSystem = {
  ...sandboxFileSystem,
  readFile(root, path) {
    return path === "client.json" && root === sandboxStateDir()
      ? Promise.resolve().then(() => readPrivateStateFile(root, path))
      : sandboxFileSystem.readFile(root, path);
  },
};

export async function disabledByFile(root: string): Promise<boolean> {
  const name = "remote-heavy.disabled";
  if ((await sandboxFileSystem.lstat(root, name)) === undefined) {
    return false;
  }
  readPrivateStateFile(root, name);
  return true;
}

function stateJson(root: string, path: string): unknown {
  return decodeWireJson(utf8.decode(readPrivateStateFile(root, path)));
}

export function configuredClient(root: string): string {
  const { client } = clientSchema.parse(stateJson(root, "client.json"));
  return ListRequestSchema.shape.client.unwrap().parse(client);
}

function mount(endpoint: string): string {
  const url = new URL(endpoint);
  if (
    !/^https:\/\/[^\s\\/?#@]+(?:\/[A-Za-z0-9_-]+)+\/?$/.test(endpoint) ||
    url.username ||
    url.password
  ) {
    throw new Error("Sandbox node must name one HTTPS tRPC mount");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url.href;
}

function requirePem(ca: string): void {
  const blocks = ca.trim().split("-----END CERTIFICATE-----");
  if (blocks.pop() !== "" || blocks.length === 0) {
    throw new Error("Sandbox CA must contain PEM certificates");
  }
  for (const block of blocks) {
    const body = block.trimStart();
    if (
      !body.startsWith("-----BEGIN CERTIFICATE-----") ||
      !new X509Certificate(body + "-----END CERTIFICATE-----").ca
    ) {
      throw new Error("Invalid sandbox CA certificate");
    }
  }
}

export function readSandboxNode(root: string): {
  node: ClientNode;
  sshBinary: string;
  identityFile: string;
} {
  requirePrivateStateDirectory(root);
  const { endpoint, spkiPin, ca, sshBinary } = nodeSchema.parse(stateJson(root, "node.json"));
  if (ca !== undefined) {
    requirePem(ca);
  }
  if (/[\\\0\uD800-\uDFFF]/u.test(sshBinary) || posix.resolve(sshBinary) !== sshBinary) {
    throw new Error("Sandbox sshBinary must be an absolute executable path");
  }
  const bearer = utf8.decode(readPrivateStateFile(root, "token")).replace(/\r?\n$/, "");
  if (
    !bearer.startsWith("ll_sbx_") ||
    bearer.length <= "ll_sbx_".length ||
    /[^A-Za-z0-9_-]/.test(bearer)
  ) {
    throw new Error("Invalid sandbox bearer");
  }
  const identityFile = posix.join(root, "id_ed25519");
  if (readPrivateStateFile(root, "id_ed25519").length === 0) {
    throw new Error("Empty sandbox SSH identity");
  }
  return {
    node: { endpoint: mount(endpoint), spkiPin, bearer, ...(ca === undefined ? {} : { ca }) },
    sshBinary,
    identityFile,
  };
}

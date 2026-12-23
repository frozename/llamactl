import type { IsolationBackend, IsolationUnit } from "@cell/executor";

import {
  type DataPlaneErrorCode,
  decodeDataPlaneError,
  HelloResponseSchema,
  SyncApplyResponseSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";
import { loadAgentConfig, otherCredentialHashes } from "@llamactl/core/config/agent-config";
import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { createMeasuredHostFacts } from "../src/sandbox/host-facts.js";
import { createSandboxService } from "../src/sandbox/node.js";

const repo = resolve(import.meta.dir, "../../..");
const compileFlags = ["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];
const fixtureLine = "output from the fake backend\n";
let dir: string;
let binary: string;
let home: string;
let disabledHome: string;
let emptyPath: string;
let database: string;
let execToken: string;
let running: Awaited<ReturnType<typeof createSandboxService>> | undefined;
const spawns: { argv: readonly string[]; stdin: string }[] = [];
const installed: { path: string; contents: string }[] = [];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeConfig(configHome: string, sandbox: unknown): string {
  const agentDir = join(configHome, ".llamactl");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const path = join(agentDir, "agent.yaml");
  writeFileSync(
    path,
    JSON.stringify({
      apiVersion: "llamactl/v1",
      kind: "AgentConfig",
      certPath: join(dir, "agent.crt"),
      keyPath: join(dir, "agent.key"),
      tokenHash: sha256(randomBytes(32)),
      fingerprint: `sha256:${sha256(randomBytes(32))}`,
      sandbox,
    }),
  );
  return path;
}

function enableSandbox(cellRoot: string): string {
  mkdirSync(cellRoot);
  database = join(cellRoot, "leases.sqlite");
  const execTokenKeyFile = join(dir, "exec.key");
  writeFileSync(execTokenKeyFile, randomBytes(32), { mode: 0o600 });
  return writeConfig(home, {
    enabled: true,
    cellRoot,
    leaseDatabasePath: database,
    execTokenKeyFile,
    imageAllowlist: [`registry.example/sandbox@sha256:${sha256(randomBytes(32))}`],
    pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
    admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
    clients: ["ci", "ops"].map((id) => ({ id, tokenHash: sha256(randomBytes(32)) })),
    dataPlane: [
      {
        flavour: "linux-container",
        host: "worker.example",
        port: 22,
        user: "cell",
        hostKeyFingerprint: `SHA256:${randomBytes(32).toString("base64").replace(/=$/, "")}`,
      },
    ],
  });
}

const unit: IsolationUnit = {
  workspaceApplier: {
    inspect: () => Promise.resolve([]),
    removeEntries: () => Promise.resolve(),
    installEntries(entries) {
      installed.push(
        ...entries.map(({ path, data }) => ({ path, contents: Buffer.from(data).toString() })),
      );
      return Promise.resolve();
    },
  },
  kill: () => Promise.resolve(),
  cleanup: () => Promise.resolve(),
  async spawn(options) {
    spawns.push({ argv: options.argv, stdin: await new Response(options.stdin).text() });
    return {
      stdout: new Blob([fixtureLine]).stream(),
      stderr: new Blob().stream(),
      exited: Promise.resolve({ rc: 0, cpuS: 0, peakRssKiB: 0 }),
    };
  },
};

function fakeBackend(workspaces: string): IsolationBackend {
  mkdirSync(workspaces);
  return {
    flavour: "linux-container",
    probe: () => Promise.resolve({ available: true, detail: "fake" }),
    createWorkspace(id): Promise<string> {
      const path = join(workspaces, id);
      mkdirSync(path);
      return Promise.resolve(path);
    },
    createLease: () => Promise.resolve(unit),
    hasUnfinishedWorkspacePublish: () => Promise.resolve(false),
    measureWorkspaceTree: () => Promise.resolve({ bytes: 0, inodes: 1 }),
    removeWorkspaceTree(id): Promise<void> {
      rmSync(join(workspaces, id), { recursive: true, force: true });
      return Promise.resolve();
    },
  };
}

async function startFixture(configPath: string): Promise<void> {
  const config = loadAgentConfig(configPath);
  const { settings } = resolveSandboxBlock(config.sandbox, otherCredentialHashes(config, config));
  if (!settings.enabled) {
    throw new Error("Invalid sandbox fixture");
  }
  running = await createSandboxService({
    settings,
    liveSettings: () => settings,
    liveClients: () => settings.clients,
    nodeName: "fixture",
    platform: "linux",
    backends: [fakeBackend(settings.workspaceRoot)],
    listContainerNames: () => [],
    sweepIntervalMs: 600_000,
    hostFacts: createMeasuredHostFacts({
      platform: "linux",
      diskPaths: [settings.cellRoot],
      readMeminfo: () => "MemAvailable: 33554432 kB\nSwapTotal: 400 kB\nSwapFree: 400 kB\n",
      loadavg: () => [1, 1, 1],
      statfs: () => ({ bsize: 4096, bavail: 26_214_400, files: 100, ffree: 50 }),
      guardBand: () => "open",
    }),
  });
  const response = await running.service.control.acquire({
    bearer: running.service.clientBearer("ci", "sandbox.acquire"),
    input: {
      client: "ci",
      kind: "check",
      class: "check-standard",
      tag: "compiled-relay-test",
      ttlS: 600,
      priority: 0,
      preemptible: true,
      requirements: { bun: "1.4.3" },
      waitMs: 0,
    },
  });
  if (!response.ok) {
    throw new Error(`Fake backend acquire failed: ${response.error.code}`);
  }
  if (!response.data.ok) {
    throw new Error(`Fake backend acquire refused: ${response.data.reason}`);
  }
  execToken = response.data.execToken;
}

function compileAgent(): void {
  const artifacts = readFileSync(join(repo, "packages/cli/src/commands/artifacts.ts"), "utf8");
  const declared = /export const AGENT_COMPILE_FLAGS = \[([^\]]+)\]/.exec(artifacts)?.[1];
  const literals = [...(declared ?? "").matchAll(/"[^"]+"/g)].map(([literal]) => literal);
  expect(literals).toEqual(compileFlags.map((flag) => JSON.stringify(flag)));
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      ...compileFlags,
      join(repo, "packages/cli/src/bin.ts"),
      "--outfile",
      binary,
    ],
    { cwd: repo, env: { HOME: home, PATH: emptyPath, TMPDIR: dir }, timeout: 230_000 },
  );
  expect(build.exitCode, build.stderr.toString()).toBe(0);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lsx-e2e-"));
  binary = join(dir, "agent");
  home = join(dir, "home");
  disabledHome = join(dir, "disabled");
  emptyPath = join(dir, "empty-path");
  mkdirSync(emptyPath);
  const configPath = enableSandbox(join(dir, "c"));
  writeConfig(disabledHome, { enabled: false });
  compileAgent();
  await startFixture(configPath);
}, 240_000);

afterAll(async () => {
  try {
    await running?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Result {
  exit: number;
  stdout: string;
  stderr: string;
}

async function invoke(
  command: string | undefined,
  {
    verb = command ?? "hello",
    args = {},
    body = new Uint8Array(),
    clientId = "ci",
    configHome = home,
    agentDir = join(configHome, ".llamactl"),
    session = {},
  }: {
    verb?: string;
    args?: Record<string, unknown>;
    body?: Uint8Array;
    clientId?: string;
    configHome?: string;
    agentDir?: string | null;
    session?: NodeJS.ProcessEnv;
  } = {},
): Promise<Result> {
  const env: NodeJS.ProcessEnv = { HOME: configHome, PATH: emptyPath, ...session };
  if (command !== undefined) {
    env["SSH_ORIGINAL_COMMAND"] = command;
  }
  const header = Buffer.from(`${JSON.stringify({ verb, execToken, args })}\n`);
  const dirArgs = agentDir === null ? [] : ["--dir", agentDir];
  const child = Bun.spawn([binary, "agent", "sandbox-exec", ...dirArgs, "--client", clientId], {
    cwd: configHome,
    env,
    stdin: Buffer.concat([header, body]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exit, stdout, stderr };
}

function expectError(
  result: Result,
  exit: 65 | 69,
  code: DataPlaneErrorCode,
  message: string,
): void {
  expect(result.exit, result.stderr).toBe(exit);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(`@@SANDBOX-ERR ${code} ${message}@@\n`);
  const decoded = decodeDataPlaneError(result.stderr, result.exit);
  expect(decoded?.code).toBe(code);
  expect(decoded?.message).toBe(message);
  expect(decoded?.sshExit).toBe(exit);
}

test("compiled forced command reaches the running agent fixture for hello", async () => {
  const result = await invoke("hello");
  expect(result.exit, result.stderr).toBe(0);
  const reply = HelloResponseSchema.parse(JSON.parse(result.stdout));
  expect(reply).toMatchObject({ flavour: "linux-container", root: "/workspace" });
  expect(reply.verbs).toContain("run");
  expect(result.stderr).toBe("");
});

async function syncFile(): Promise<void> {
  const path = "source.txt";
  const contents = Buffer.from("fixture source\n");
  const archive = Buffer.from(await new Bun.Archive({ [path]: contents }).bytes());
  const mtime = Number.parseInt(archive.subarray(136, 148).toString("ascii").trim(), 8) * 1000;
  const planned = await invoke("sync-plan", {
    args: {
      manifest: [
        { path, type: "file", size: contents.length, mode: 0o644, mtime, sha256: sha256(contents) },
      ],
    },
  });
  expect(planned.exit, planned.stderr).toBe(0);
  expect(planned.stderr).toBe("");
  const plan = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout));
  expect(plan.need).toEqual([path]);
  const applied = await invoke("sync-apply", {
    args: { planId: plan.planId, bytes: archive.length },
    body: archive,
  });
  expect(applied.exit, applied.stderr).toBe(0);
  expect(applied.stderr).toBe("");
  expect(SyncApplyResponseSchema.parse(JSON.parse(applied.stdout))).toMatchObject({ applied: 1 });
  expect(installed).toEqual([{ path, contents: contents.toString() }]);
}

test("compiled sync and run use the acquired lease's in-process runtime", async () => {
  await syncFile();
  const argv = ["fake-program", "argument"];
  const input = "input for the fake backend";
  const result = await invoke("run", {
    args: {
      execId: randomUUID(),
      argv,
      cwd: ".",
      env: {},
      timeoutS: 5,
      outputMaxBytes: 4096,
      stdin: Buffer.from(input).toString("base64"),
    },
  });
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stdout).toBe(fixtureLine);
  expect(result.stderr).toStartWith("@@SANDBOX-RC 0 ");
  expect(spawns).toEqual([{ argv, stdin: input }]);
}, 30_000);

test("a declared client cannot use another client's lease", async () => {
  expectError(await invoke("hello", { clientId: "ops" }), 65, "lease_invalid", "Invalid lease");
});

test("Cell refuses a header verb different from the SSH command", async () => {
  expectError(await invoke("hello", { verb: "version" }), 65, "reject", "Invalid request header");
});

test.each([undefined, "hello extra", "hello;id"])(
  "rejects malformed SSH command %j",
  async (command) => {
    expectError(await invoke(command), 65, "reject", "Invalid request header");
  },
);

// Kills: the compiled forced command reading its agent.yaml location from the session.
test("compiled forced command takes its agent directory from argv only", async () => {
  const disabledDir = join(disabledHome, ".llamactl");
  const session = { HOME: disabledHome, LLAMACTL_AGENT_DIR: disabledDir };
  const result = await invoke("hello", { session });
  expect(result.exit, result.stderr).toBe(0);
  expect(HelloResponseSchema.parse(JSON.parse(result.stdout))).toMatchObject({
    root: "/workspace",
  });
  expectError(
    await invoke("hello", { agentDir: null }),
    69,
    "unavailable",
    "Forced command has no agent directory; re-issue its authorized_keys line",
  );
});

function databaseState(): ({ sha256: string; size: number; mtimeMs: number } | undefined)[] {
  return [database, `${database}-wal`, `${database}-shm`].map((path) => {
    const info = statSync(path, { throwIfNoEntry: false });
    return info && { sha256: sha256(readFileSync(path)), size: info.size, mtimeMs: info.mtimeMs };
  });
}

test("agent-down and local refusals leave the closed database and sidecars untouched", async () => {
  await running?.close();
  const snapshot = databaseState();
  expect(snapshot[0]?.size).toBeGreaterThan(0);
  expectError(await invoke("hello"), 69, "unavailable", "Backend unavailable");
  expect(databaseState()).toEqual(snapshot);
  expectError(
    await invoke("hello", { configHome: disabledHome }),
    69,
    "unavailable",
    "Sandbox disabled",
  );
  expect(databaseState()).toEqual(snapshot);
  expectError(await invoke("hello", { clientId: "ghost" }), 65, "lease_invalid", "Invalid lease");
  expect(databaseState()).toEqual(snapshot);
  expectError(await invoke("hello extra"), 65, "reject", "Invalid request header");
  expect(databaseState()).toEqual(snapshot);
}, 45_000);

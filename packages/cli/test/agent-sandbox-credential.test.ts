import { SandboxConfigSchema } from "@llamactl/core/config/agent-sandbox-config";
import { agentConfig as agentConfigMod, auth } from "@llamactl/remote";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import {
  parseEd25519PublicKey,
  resolveAgentBinary,
  runAgentSandboxCredential,
  type SandboxCredentialDeps,
} from "../src/commands/agent-sandbox-credential.js";
import { runAgent } from "../src/commands/agent.js";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams, parseJsonRecord } from "./helpers.js";

const CI = { id: "ci", tokenHash: "d".repeat(64) };
const OPS = { id: "ops", tokenHash: "f".repeat(64), priorityCap: 2, maintenance: true };
const BEARER = "e".repeat(64);
const BEARER_COMMENT = "# Preserve this comment on the automation token.";
const BIN = "/opt/llamactl/bin/llamactl-agent";

let dir: string;
let configPath: string;
let execKeyPath: string;

function enabledSandbox(): Record<string, unknown> {
  return {
    enabled: true,
    cellRoot: join(dir, "cell"),
    workspaceRoot: join(dir, "cell", "workspaces"),
    dependencyCacheRoot: join(dir, "cell", "cache"),
    dependencyRoot: join(dir, "cell", "dependencies"),
    imageAllowlist: [`registry.example/sandbox@sha256:${"c".repeat(64)}`],
    leaseDatabasePath: join(dir, "leases.sqlite"),
    execTokenKeyFile: execKeyPath,
    pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
    admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
    clients: [CI, OPS],
    dataPlane: [
      {
        flavour: "linux-container",
        host: "sandbox.worker.example",
        port: 22,
        user: "cell",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      },
    ],
  };
}

function controlKeys(): Record<string, unknown>[] {
  return [
    {
      issuer: "controller.example",
      keyId: "test-key",
      algorithm: "EdDSA",
      publicKeyFile: join(dir, "keys", "control.pub"),
      clients: [CI.id],
      nodes: ["worker-1"],
    },
  ];
}

function fixture(sandbox: unknown): void {
  const yaml = stringify({
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    nodeName: "worker-1",
    certPath: join(dir, "agent.crt"),
    keyPath: join(dir, "agent.key"),
    tokenHash: "a".repeat(64),
    fingerprint: `sha256:${"b".repeat(64)}`,
    sandbox,
  });
  writeFileSync(
    configPath,
    `${yaml}bearerTokens:
  - name: automation
    ${BEARER_COMMENT}
    tokenHash: ${BEARER}
    createdAt: 2026-11-29
`,
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-sandbox-credential-"));
  configPath = join(dir, "agent.yaml");
  execKeyPath = join(dir, "keys", "exec.key");
  fixture(enabledSandbox());
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(
  args: readonly string[],
  deps?: SandboxCredentialDeps,
): ReturnType<typeof captureProcessStreams<number>> {
  return captureProcessStreams(() => runAgentSandboxCredential([...args, "--dir", dir], deps));
}

function configText(): string {
  return readFileSync(configPath, "utf8");
}

function bearerBlock(): string | undefined {
  return /^bearerTokens:\n(?: [^\n]*\n)+/m.exec(configText())?.[0];
}

async function refuses(
  args: readonly string[],
  reason: string,
  deps?: SandboxCredentialDeps,
): Promise<void> {
  const before = configText();
  const { result, stdout, stderr } = await run(args, deps);
  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("agent sandbox-credential: ");
  expect(stderr).toContain(reason);
  expect(stderr).not.toMatch(/[a-f0-9]{64}/);
  expect(configText()).toBe(before);
}

test("agent dispatch shows a bare token once and writes only its hash", async () => {
  const { result, stdout, stderr } = await captureProcessStreams(() =>
    runAgent(["sandbox-credential", "issue", "build", `--dir=${dir}`]),
  );
  expect(result).toBe(0);
  expect(stdout).toMatch(/^ll_sbx_[A-Za-z0-9_-]{32}\n$/);
  const token = stdout.trimEnd();
  const hash = auth.hashToken(token);
  expect(stderr).not.toContain(token);
  expect(configText()).toContain(hash);
  expect(configText()).not.toContain(token);
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      expect(readFileSync(join(entry.parentPath, entry.name), "utf8")).not.toContain(token);
    }
  }
  expect(stdout).not.toContain(hash);
  expect(stderr).not.toContain(hash);
});

test("issue --json emits one record and stores no plaintext", async () => {
  const { result, stdout, stderr } = await run(["issue", "build", "--json"]);
  expect(result).toBe(0);
  expect(stdout.split("\n")).toHaveLength(2);
  const { clientId, token } = parseJsonRecord(stdout);
  expect(Object.keys(parseJsonRecord(stdout))).toEqual(["clientId", "token"]);
  expect(clientId).toBe("build");
  expect(typeof token).toBe("string");
  if (typeof token !== "string") throw new Error("missing token");
  expect(token).toMatch(/^ll_sbx_[A-Za-z0-9_-]{32}$/);
  expect(configText()).toContain(auth.hashToken(token));
  expect(configText()).not.toContain(token);
  expect(stderr).not.toContain(token);
  expect(stderr).not.toContain(auth.hashToken(token));
});

test("issue and revoke hot reload through the same reader and preserve other opaque bytes", async () => {
  const read = agentConfigMod.sandboxConfigReader(configPath);
  const beforeBlock = bearerBlock();
  expect(beforeBlock).toContain(BEARER_COMMENT);
  expect(read()).toMatchObject({ enabled: true, clients: [{ id: "ci" }, { id: "ops" }] });
  const issued = await run(["issue", "build", "--priority-cap", "3", "--maintenance"]);
  expect(issued.result).toBe(0);
  expect(read()).toMatchObject({
    enabled: true,
    clients: [
      { id: "ci" },
      { id: "ops" },
      {
        id: "build",
        priorityCap: 3,
        maintenance: true,
        tokenHash: auth.hashToken(issued.stdout.trimEnd()),
      },
    ],
  });
  expect(bearerBlock()).toBe(beforeBlock);
  expect(configText()).not.toMatch(/priorityCap: 0|maintenance: false|workspaceRetention:/);

  const revoked = await run(["revoke", "build"]);
  expect(revoked.result).toBe(0);
  expect(revoked.stdout).toBe("");
  expect(revoked.stderr).not.toMatch(/[a-f0-9]{64}/);
  expect(read()).toMatchObject({ enabled: true, clients: [{ id: "ci" }, { id: "ops" }] });
  expect(bearerBlock()).toBe(beforeBlock);
});

test("issue produces no token when agent.yaml cannot be saved", async () => {
  chmodSync(dir, 0o500);
  try {
    await refuses(["issue", "build"], "could not save agent.yaml");
  } finally {
    chmodSync(dir, 0o700);
  }
});

// Kills: skipping the final agent.yaml stat check or unlocking before the save.
test.each([
  ["issue", "build"],
  ["revoke", "ops"],
])("%s preserves an edit made by another writer before save", async (command, id) => {
  const concurrent = `# Written by another editor\n${configText()}`;
  const lockPath = `${configPath}.sandbox-credential.lock`;
  const { result, stdout, stderr } = await run([command, id], {
    onSave: (phase) => {
      if (phase !== "before") return;
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);
      writeFileSync(configPath, concurrent);
    },
  });
  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("agent.yaml changed while editing");
  expect(configText()).toBe(concurrent);
  expect(existsSync(lockPath)).toBe(false);
});

// Kills: skipping readback or verifying only the client id after issue.
test.each([
  ["issue", "build", [CI, OPS, { id: "build", tokenHash: "7".repeat(64) }]],
  ["revoke", "ops", [CI, OPS]],
] as const)(
  "%s withholds success when the saved client change is replaced",
  async (command, id, clients) => {
    const lockPath = `${configPath}.sandbox-credential.lock`;
    const { result, stdout, stderr } = await run([command, id], {
      onSave: (phase) => {
        if (phase !== "after") return;
        expect(existsSync(lockPath)).toBe(true);
        fixture({ ...enabledSandbox(), clients });
      },
    });
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "agent sandbox-credential: could not verify the sandbox client change in agent.yaml\n",
    );
    expect(existsSync(lockPath)).toBe(false);
  },
);

// Kills: bypassing, stealing, or failing immediately on a held credential lock.
test.each([
  ["issue", "build"],
  ["revoke", "ops"],
])("%s times out without writing when the credential lock is held", async (command, id) => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  const lockContents = "held by another credential command";
  writeFileSync(lockPath, lockContents, { mode: 0o600 });
  const lockIno = statSync(lockPath).ino;
  const started = performance.now();
  await refuses([command, id], `timed out waiting for the credential lock ${lockPath}`);
  expect(performance.now() - started).toBeGreaterThanOrEqual(200);
  expect(statSync(lockPath).ino).toBe(lockIno);
  expect(readFileSync(lockPath, "utf8")).toBe(lockContents);
});

function exitedPid(): number {
  const { pid, exitCode } = Bun.spawnSync(["true"]);
  expect(exitCode).toBe(0);
  return pid;
}

test("the credential lock records the owner pid while it is held", async () => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  let held = "";
  const { result } = await run(["revoke", "ops"], {
    onSave: (phase) => {
      if (phase === "before") held = readFileSync(lockPath, "utf8");
    },
  });
  expect(result).toBe(0);
  expect(held).toMatch(/^\d+ [0-9a-f]{32}\n$/);
  expect(held.split(" ")[0]).toBe(String(process.pid));
  expect(existsSync(lockPath)).toBe(false);
});

// Kills: a crashed command blocking every later issue and revoke.
test.each([
  ["issue", "build"],
  ["revoke", "ops"],
])("%s replaces a lock whose owner process has exited", async (command, id) => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  writeFileSync(lockPath, `${String(exitedPid())} ${"0".repeat(32)}\n`, { mode: 0o600 });
  const { result, stderr } = await run([command, id]);
  expect(stderr).not.toContain("timed out");
  expect(result).toBe(0);
  expect(existsSync(lockPath)).toBe(false);
  expect(readdirSync(dir).filter((name) => name.includes(".lock"))).toEqual([]);
});

test("a lock without an owner record is replaced once it is old", async () => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  writeFileSync(lockPath, "", { mode: 0o600 });
  const past = new Date(Date.now() - 60_000);
  utimesSync(lockPath, past, past);
  const { result } = await run(["revoke", "ops"]);
  expect(result).toBe(0);
  expect(existsSync(lockPath)).toBe(false);
});

test("the timeout names the lock path and its running owner", async () => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  const contents = `${String(process.pid)} ${"1".repeat(32)}\n`;
  writeFileSync(lockPath, contents, { mode: 0o600 });
  await refuses(
    ["revoke", "ops"],
    `credential lock ${lockPath} held by pid ${String(process.pid)}`,
  );
  expect(readFileSync(lockPath, "utf8")).toBe(contents);
});

// Kills: saving, or unlinking another command's lock, after the lock changed hands.
test("a command whose lock was replaced neither saves nor removes the new lock", async () => {
  const lockPath = `${configPath}.sandbox-credential.lock`;
  const replacement = `${String(process.pid)} ${"2".repeat(32)}\n`;
  const before = configText();
  const { result, stdout, stderr } = await run(["revoke", "ops"], {
    onSave: (phase) => {
      if (phase === "before") writeFileSync(lockPath, replacement);
    },
  });
  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("credential lock was taken over");
  expect(configText()).toBe(before);
  expect(readFileSync(lockPath, "utf8")).toBe(replacement);
});

// Kills: reporting successful revocation without persisting the removal.
test("successful revoke leaves the id absent on a fresh load", async () => {
  const { result, stdout, stderr } = await run(["revoke", "ops"]);
  expect(result).toBe(0);
  expect(stdout).toBe("");
  expect(stderr).toBe("revoked sandbox client\n");
  const { sandbox } = agentConfigMod.loadAgentConfig(configPath);
  expect(SandboxConfigSchema.parse(sandbox).clients).toEqual([
    { ...CI, priorityCap: 0, maintenance: false },
  ]);
  expect(existsSync(`${configPath}.sandbox-credential.lock`)).toBe(false);
});

test.each([
  { args: ["issue", "ci"], reason: "already exists" },
  { args: ["issue", "bad id"], reason: "valid sandbox client id" },
  { args: ["issue", "build", "--priority-cap=4"], reason: "integer from 0 to 3" },
  { args: ["issue", "build", "--priority-cap=x"], reason: "integer from 0 to 3" },
  { args: ["issue", "build", "--priority-cap="], reason: "integer from 0 to 3" },
  { args: ["issue", "build", "--out=-"], reason: "unknown flag" },
  { args: ["issue", "build", "--json=true"], reason: "does not take a value" },
  { args: ["issue"], reason: "valid sandbox client id" },
  { args: ["issue", "first", "second"], reason: "unexpected positional" },
  { args: ["revoke", "unknown"], reason: "unknown sandbox client" },
  { args: ["revoke", "ops", "--disable=yes"], reason: "does not take a value" },
  { args: ["issue", "build", "--disable"], reason: "unknown flag" },
])("refuses $args without changing agent.yaml", async ({ args, reason }) => {
  await refuses(args, reason);
});

test("revoke refuses a client that controlKeys still reference", async () => {
  fixture({ ...enabledSandbox(), controlKeys: controlKeys() });
  await refuses(["revoke", "ci"], "still referenced by controlKeys");
  await refuses(["revoke", "ci", "--disable"], "still referenced by controlKeys");
});

test.each([
  ["issue", "build"],
  ["revoke", "ops"],
])("%s refuses to save an enabled block with control keys", async (command, id) => {
  fixture({ ...enabledSandbox(), controlKeys: controlKeys() });
  await refuses([command, id], "controlKeys are not supported");
});

test("issue refuses an absent sandbox block", async () => {
  fixture(undefined);
  await refuses(["issue", "build"], "no sandbox block");
});

test.each(["issue", "revoke", "list"])(
  "%s refuses an invalid block without echoing its values",
  async (command) => {
    const marker = "private-config-value";
    fixture({ enabled: true, unexpected: marker });
    const args = command === "list" ? [command] : [command, "ci"];
    await refuses(args, "invalid sandbox block");
    expect((await run(args)).stderr).not.toContain(marker);
  },
);

test.each(["issue", "revoke"])(
  "%s refuses to save a block with a remaining credential hash collision",
  async (command) => {
    fixture({ ...enabledSandbox(), clients: [{ ...CI, tokenHash: BEARER }, OPS] });
    await refuses(
      [command, command === "issue" ? "build" : "ops"],
      "hash is also another credential",
    );
  },
);

test("revoke refuses the last enabled client even without a control key", async () => {
  fixture({ ...enabledSandbox(), clients: [OPS], controlKeys: [] });
  await refuses(["revoke", "ops"], "last client while sandbox is enabled");
  await refuses(["revoke", "ops"], "revoke ops --disable");
});

// Kills: leaving no single command that revokes a lone client and stops sandbox use, and a
// message that says re-enabling needs a restart when a live disable leaves the service running,
// or that ties the restart to the block's startup value when an ignored block starts no service.
test("revoke --disable revokes the last client and disables the sandbox in one write", async () => {
  fixture({ ...enabledSandbox(), clients: [OPS], controlKeys: [] });
  const read = agentConfigMod.sandboxConfigReader(configPath);
  expect(read()).toMatchObject({ enabled: true });
  const phases: string[] = [];
  const { result, stdout, stderr } = await run(["revoke", "ops", "--disable"], {
    onSave: (phase) => phases.push(phase),
  });
  expect(result).toBe(0);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    "revoked sandbox client and disabled the sandbox; a running agent stops sandbox use without a restart, and enabling it again needs a restart unless the sandbox service started when the agent did\n",
  );
  expect(phases).toEqual(["before", "after"]);
  expect(read()).toEqual({ enabled: false });
  const { sandbox } = agentConfigMod.loadAgentConfig(configPath);
  const block = SandboxConfigSchema.parse(sandbox);
  expect(block).toMatchObject({ enabled: false, cellRoot: join(dir, "cell") });
  expect(block.clients).toBeUndefined();
  expect(bearerBlock()).toContain(BEARER_COMMENT);
});

test("revoke --disable keeps the other clients of a disabled sandbox", async () => {
  expect((await run(["revoke", "ops", "--disable"])).result).toBe(0);
  const { sandbox } = agentConfigMod.loadAgentConfig(configPath);
  expect(SandboxConfigSchema.parse(sandbox)).toMatchObject({
    enabled: false,
    clients: [{ id: "ci" }],
  });
});

// Kills: no CLI path that revokes a client of an enabled block with control keys, which plain
// revoke refuses to save, and a write the running agent would ignore instead of reading as a
// disable that ends leases.
test("revoke --disable revokes a client of a block with control keys and keeps the keys", async () => {
  fixture({ ...enabledSandbox(), controlKeys: controlKeys() });
  const block = agentConfigMod.sandboxBlockReader(configPath);
  const ignored = await captureProcessStreams(() => Promise.resolve(block()));
  expect(ignored.result).toBeUndefined();
  expect(ignored.stderr).toContain("controlKeys are not supported");
  const { result, stdout, stderr } = await run(["revoke", "ops", "--disable"]);
  expect(result).toBe(0);
  expect(stdout).toBe("");
  expect(stderr).toStartWith("revoked sandbox client and disabled the sandbox;");
  expect(block()).toEqual({ enabled: false });
  const { sandbox } = agentConfigMod.loadAgentConfig(configPath);
  expect(SandboxConfigSchema.parse(sandbox)).toMatchObject({
    enabled: false,
    clients: [{ id: "ci" }],
    controlKeys: [{ keyId: "test-key", clients: ["ci"] }],
  });
  expect(bearerBlock()).toContain(BEARER_COMMENT);
});

test("revoke removes the clients key for the last disabled client", async () => {
  fixture({ enabled: false, clients: [CI] });
  expect((await run(["revoke", "ci"])).result).toBe(0);
  const { sandbox } = agentConfigMod.loadAgentConfig(configPath);
  expect(sandbox).toEqual({ enabled: false });
  expect(SandboxConfigSchema.safeParse(sandbox).success).toBe(true);
});

test("list reports client metadata and status without exposing hashes", async () => {
  const { result, stdout, stderr } = await run(["list"]);
  expect(result).toBe(0);
  expect(stdout).toBe("ci priorityCap=0 maintenance=false\nops priorityCap=2 maintenance=true\n");
  expect(stderr).toBe("sandbox enabled=true\n");
  expect(stdout + stderr).not.toMatch(/[a-f0-9]{64}|tokenHash/);
});

test("list --json keeps enabled status off stdout", async () => {
  const { result, stdout, stderr } = await run(["list", "--json"]);
  expect(result).toBe(0);
  expect(stdout).toBe(
    '[{"id":"ci","priorityCap":0,"maintenance":false},{"id":"ops","priorityCap":2,"maintenance":true}]\n',
  );
  expect(stderr).toBe("sandbox enabled=true\n");
  expect(stdout + stderr).not.toMatch(/[a-f0-9]{64}|tokenHash/);
});

test.each([undefined, {}, { enabled: false }])(
  "list --json reports empty for %p",
  async (sandbox) => {
    fixture(sandbox);
    expect(await run(["list", "--json"])).toEqual({
      result: 0,
      stdout: "[]\n",
      stderr: "sandbox enabled=false\n",
    });
  },
);

test("init-exec-key creates a private raw key with no temporary file or secret output", async () => {
  const parent = join(dir, "keys");
  mkdirSync(parent);
  const { result, stdout, stderr } = await run(["init-exec-key"]);
  expect(result).toBe(0);
  const bytes = readFileSync(execKeyPath);
  expect(bytes.byteLength).toBe(32);
  expect(statSync(execKeyPath).mode & 0o777).toBe(0o600);
  expect(readdirSync(parent)).toEqual(["exec.key"]);
  expect(stdout).toBe("");
  expect(stderr).toContain("restart");
  expect(stdout + stderr).not.toContain(bytes.toString("hex"));
  expect(stdout + stderr).not.toContain(bytes.toString("base64"));
});

test("init-exec-key rerun leaves an existing correct key untouched", async () => {
  mkdirSync(join(dir, "keys"));
  expect((await run(["init-exec-key"])).result).toBe(0);
  const before = readFileSync(execKeyPath);
  const ino = statSync(execKeyPath).ino;
  const { result, stdout, stderr } = await run(["init-exec-key"]);
  expect(result).toBe(0);
  expect(stdout).toBe("");
  expect(stderr).toContain("exists");
  expect(readFileSync(execKeyPath)).toEqual(before);
  expect(statSync(execKeyPath).ino).toBe(ino);
});

test("init-exec-key refuses a wide key file without changing its bytes or mode", async () => {
  mkdirSync(join(dir, "keys"));
  const key = randomBytes(32);
  writeFileSync(execKeyPath, key);
  chmodSync(execKeyPath, 0o644);
  await refuses(["init-exec-key"], "private regular file");
  expect(statSync(execKeyPath).mode & 0o777).toBe(0o644);
  expect(readFileSync(execKeyPath)).toEqual(key);
});

test("init-exec-key refuses a symlink and leaves its target alone", async () => {
  mkdirSync(join(dir, "keys"));
  const target = join(dir, "target");
  const key = randomBytes(32);
  writeFileSync(target, key, { mode: 0o600 });
  symlinkSync(target, execKeyPath);
  await refuses(["init-exec-key"], "private regular file");
  expect(lstatSync(execKeyPath).isSymbolicLink()).toBe(true);
  expect(readlinkSync(execKeyPath)).toBe(target);
  expect(readFileSync(target)).toEqual(key);
});

test("init-exec-key refuses a missing parent without creating a directory", async () => {
  await refuses(["init-exec-key"], "existing directory");
  expect(existsSync(join(dir, "keys"))).toBe(false);
});

test("init-exec-key refuses a missing setting", async () => {
  fixture({ enabled: false });
  await refuses(["init-exec-key"], "must be an absolute path");
});

function wireKey(type: string, bytes: Buffer): string {
  const blob = Buffer.alloc(8 + type.length + bytes.length);
  blob.writeUInt32BE(type.length, 0);
  blob.write(type, 4);
  blob.writeUInt32BE(bytes.length, 4 + type.length);
  bytes.copy(blob, 8 + type.length);
  return blob.toString("base64");
}

function pubkey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  if (x === undefined) throw new Error("missing public key bytes");
  return `ssh-ed25519 ${wireKey("ssh-ed25519", Buffer.from(x, "base64url"))}`;
}

test("authorized-keys-line prints the exact restricted line for a declared client", async () => {
  const key = pubkey();
  const path = join(dir, "data-plane.pub");
  writeFileSync(path, `${key} disposable comment\n`);
  const { result, stdout, stderr } = await run([
    "authorized-keys-line",
    `--pubkey=${path}`,
    "--from=192.0.2.10",
    `--agent-bin=${BIN}`,
    "--client=ci",
  ]);
  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).toBe(
    `restrict,from="192.0.2.10",command="${BIN} agent sandbox-exec --dir ${dir} --client ci" ${key}\n`,
  );
  expect(readdirSync(dir, { recursive: true })).not.toContain("authorized_keys");
});

function sshArgs(from = "2001:db8::10", path = BIN, client = "ops"): string[] {
  return [
    "authorized-keys-line",
    "--pubkey",
    "-",
    "--from",
    from,
    "--client",
    client,
    "--agent-bin",
    path,
  ];
}

test("authorized-keys-line accepts IPv6 and reads a key from injected stdin", async () => {
  const key = pubkey();
  const { result, stdout, stderr } = await run(sshArgs(), { readStdin: () => key });
  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).toBe(
    `restrict,from="2001:db8::10",command="${BIN} agent sandbox-exec --dir ${dir} --client ops" ${key}\n`,
  );
});

test("compiled binary resolution uses execPath, and an explicit override wins", () => {
  const runtime = { main: "/$bunfs/root/llamactl", execPath: "/opt/x/llamactl-agent" };
  expect(resolveAgentBinary(runtime)).toBe(runtime.execPath);
  expect(resolveAgentBinary(runtime, BIN)).toBe(BIN);
});

test("authorized-keys-line refuses source runtime without --agent-bin", async () => {
  await refuses(sshArgs().slice(0, -2), "--agent-bin is required", {
    readStdin: pubkey,
    runtime: { main: join(dir, "bin.ts"), execPath: "/opt/bun/bin/bun" },
  });
});

test("authorized-keys-line requires --client", async () => {
  await refuses([...sshArgs().slice(0, 5), "--agent-bin", BIN], "valid sandbox client id", {
    readStdin: pubkey,
  });
});

test("authorized-keys-line refuses an unknown client", async () => {
  await refuses(sshArgs(undefined, undefined, "unknown"), "unknown sandbox client", {
    readStdin: pubkey,
  });
});

test("authorized-keys-line refuses a malformed client id", async () => {
  await refuses(sshArgs(undefined, undefined, 'bad"id'), "valid sandbox client id", {
    readStdin: pubkey,
  });
});

test.each([
  ["RSA", (): string => `ssh-rsa ${wireKey("ssh-rsa", randomBytes(32))}`],
  ["non-canonical base64", (): string => `${pubkey()}=`],
  ["different inner type", (): string => `ssh-ed25519 ${wireKey("ssh-other11", randomBytes(32))}`],
  ["wrong length", (): string => `ssh-ed25519 ${wireKey("ssh-ed25519", randomBytes(31))}`],
  ["leading options", (): string => `restrict ${pubkey()}`],
  ["multiple lines", (): string => `${pubkey()}\n${pubkey()}`],
  ["embedded quote", (): string => `${pubkey()} bad"comment`],
  ["control character", (): string => `${pubkey()} bad\tcomment`],
  ["empty input", (): string => ""],
] as const)("authorized-keys-line refuses %s", async (_name, readStdin) => {
  await refuses(sshArgs(), "single canonical ssh-ed25519", { readStdin });
});

test("authorized-keys-line refuses a public key file larger than 16 KiB", async () => {
  const path = join(dir, "big.pub");
  writeFileSync(path, `${pubkey()} ${"x".repeat(16 * 1024)}`);
  await refuses(sshArgs().with(2, path), "exceeds 16 KiB");
});

test("ed25519 parser accepts a complete public key at the 16 KiB limit", () => {
  const key = pubkey();
  const comment = "x".repeat(16 * 1024 - key.length - 2);
  expect(parseEd25519PublicKey(`${key} ${comment}\n`)).toBe(key);
});

test.each([
  "10.0.0.0/8",
  "*",
  "host.example",
  "192.0.2.1,192.0.2.2",
  '192.0.2.1"',
  "fe80::1%en0",
  "",
])("authorized-keys-line refuses invalid --from %p", async (from) => {
  await refuses(sshArgs(from), "literal IPv4 or IPv6", { readStdin: pubkey });
});

// Kills: a forced command that falls back to the session environment for its agent.yaml.
test("authorized-keys-line refuses an agent directory it cannot pin in the forced command", async () => {
  const spaced = join(dir, "agent dir");
  mkdirSync(spaced);
  writeFileSync(join(spaced, "agent.yaml"), configText());
  const { result, stdout, stderr } = await captureProcessStreams(() =>
    runAgentSandboxCredential([...sshArgs(), "--dir", spaced], { readStdin: pubkey }),
  );
  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("--dir must be a clean absolute path");
});

test.each(["relative/agent", "/opt/agent binary", "/opt/../agent", '/opt/agent"', "/opt//agent"])(
  "authorized-keys-line refuses invalid --agent-bin %s",
  async (path) => {
    await refuses(sshArgs(undefined, path), "clean absolute path", { readStdin: pubkey });
  },
);

test.each([[], ["help"], ["--help"], ["-h"], ["issue", "--help"]])(
  "help %p exits successfully on stdout",
  async (...args) => {
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runAgentSandboxCredential(args),
    );
    expect(result).toBe(0);
    expect(stdout).toContain("Usage: llamactl agent sandbox-credential");
    expect(stderr).toBe("");
  },
);

test("refuses an unknown subcommand", async () => {
  await refuses(["unknown"], "unknown subcommand");
});

test("refuses a value flag with no following argument", async () => {
  const { result, stdout, stderr } = await captureProcessStreams(() =>
    runAgentSandboxCredential(["list", `--dir=${dir}`, "--dir"]),
  );
  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("--dir requires a value");
});

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  runSandboxExec,
  SANDBOX_EXEC_DISABLED,
  type SandboxExecDeps,
} from "../src/commands/agent-sandbox-exec.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let dir: string;
const backendLine = "@@SANDBOX-ERR unavailable Backend unavailable@@\n";
const reissueLine =
  "@@SANDBOX-ERR unavailable Forced command has no agent directory; re-issue its authorized_keys line@@\n";
const disabledLine = "@@SANDBOX-ERR unavailable Sandbox disabled@@\n";
const headerLine = "@@SANDBOX-ERR reject Invalid request header@@\n";
const leaseLine = "@@SANDBOX-ERR lease_invalid Invalid lease@@\n";

function digest(): string {
  return randomBytes(32).toString("hex");
}

function commandEnv(): NodeJS.ProcessEnv {
  return { SSH_ORIGINAL_COMMAND: "hello" };
}

function argv(client = "ci"): string[] {
  return ["--dir", dir, "--client", client];
}

function enabledSandbox(cellRoot = join(dir, "c")): Record<string, unknown> {
  return {
    enabled: true,
    cellRoot,
    imageAllowlist: [`registry.example/sandbox@sha256:${digest()}`],
    leaseDatabasePath: join(cellRoot, "leases.sqlite"),
    execTokenKeyFile: join(dir, "exec.key"),
    pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
    admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
    clients: ["ci", "ops"].map((id) => ({ id, tokenHash: digest() })),
    dataPlane: [
      {
        flavour: "linux-container",
        host: "worker.example",
        port: 22,
        user: "cell",
        hostKeyFingerprint: `SHA256:${randomBytes(32).toString("base64").replace(/=$/, "")}`,
      },
    ],
  };
}

function writeConfig(sandbox: unknown, agentDir = dir): void {
  writeFileSync(
    join(agentDir, "agent.yaml"),
    JSON.stringify({
      apiVersion: "llamactl/v1",
      kind: "AgentConfig",
      certPath: join(dir, "agent.crt"),
      keyPath: join(dir, "agent.key"),
      tokenHash: digest(),
      fingerprint: `sha256:${digest()}`,
      sandbox,
    }),
  );
}

function instrument(env: NodeJS.ProcessEnv): {
  env: NodeJS.ProcessEnv;
  stdin: ReturnType<typeof mock<SandboxExecDeps["stdin"]>>;
  writeOut: ReturnType<typeof mock<SandboxExecDeps["writeOut"]>>;
  writeErr: ReturnType<typeof mock<SandboxExecDeps["writeErr"]>>;
  relay: ReturnType<typeof mock<SandboxExecDeps["relay"]>>;
} {
  return {
    env,
    stdin: mock(() => new ReadableStream<Uint8Array>()),
    writeOut: mock(),
    writeErr: mock(),
    relay: mock(() => Promise.resolve(17)),
  };
}

async function expectRefusal(
  args: string[],
  env: NodeJS.ProcessEnv,
  exit: number,
  line: string,
): Promise<void> {
  const deps = instrument(env);
  expect(await runSandboxExec(args, deps)).toBe(exit);
  expect(deps.stdin).not.toHaveBeenCalled();
  expect(deps.relay).not.toHaveBeenCalled();
  expect(deps.writeOut).not.toHaveBeenCalled();
  expect(deps.writeErr.mock.calls.map(([bytes]) => Buffer.from(bytes).toString())).toEqual([line]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lsx-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const invalidArgs: [string, () => string[]][] = [
  ["absent flags", (): string[] => []],
  ["missing client value", (): string[] => ["--dir", dir, "--client"]],
  ["missing client", (): string[] => ["--dir", dir]],
  ["empty inline client", (): string[] => ["--dir", dir, "--client="]],
  ["space in id", (): string[] => argv("a b")],
  ["leading dash", (): string[] => argv("-x")],
  ["overlong id", (): string[] => argv("a".repeat(129))],
  ["duplicate client", (): string[] => [...argv(), "--client=ops"]],
  ["extra positional", (): string[] => [...argv(), "ops"]],
  ["relative directory", (): string[] => ["--dir", "agent", "--client", "ci"]],
  ["empty directory", (): string[] => ["--dir", "", "--client", "ci"]],
  ["unnormalized directory", (): string[] => ["--dir", `${dir}/../x`, "--client", "ci"]],
  ["inline directory", (): string[] => [`--dir=${dir}`, "--client", "ci"]],
  ["directory after client", (): string[] => ["--client", "ci", "--dir", dir]],
  ["legacy form with an invalid id", (): string[] => ["--client", "a b"]],
];

test.each(invalidArgs)("rejects argv with %s", async (_label, args) => {
  writeConfig(enabledSandbox());
  await expectRefusal(args(), commandEnv(), 69, backendLine);
});

// Kills: resolving the agent directory from the session environment for an old line.
test.each([
  ["split", ["--client", "ci"]],
  ["inline", ["--client=ci"]],
])(
  "asks for a forced command without --dir in the %s form to be re-issued",
  async (_label, args) => {
    writeConfig(enabledSandbox());
    await expectRefusal(args, { ...commandEnv(), LLAMACTL_AGENT_DIR: dir }, 69, reissueLine);
  },
);

test("reports an unavailable config", async () => {
  await expectRefusal(argv(), commandEnv(), 69, backendLine);
});

test("reports an unparseable agent config", async () => {
  writeFileSync(join(dir, "agent.yaml"), "broken: [");
  await expectRefusal(argv(), commandEnv(), 69, backendLine);
});

test.each([
  ["absent", undefined],
  ["disabled", { enabled: false }],
  ["invalid", { enabled: true }],
] as const)(
  "treats the %s sandbox block as disabled before checking the command",
  async (_label, sandbox) => {
    writeConfig(sandbox);
    expect(SANDBOX_EXEC_DISABLED).toBe("disabled");
    await expectRefusal(argv(), {}, 69, disabledLine);
  },
);

test.each([
  undefined,
  "",
  "hello extra",
  "HELLO",
  "hello;id",
  "a".repeat(33),
  "hello --client ops",
])("rejects malformed command %j before checking client membership", async (command) => {
  writeConfig(enabledSandbox());
  const env = command === undefined ? {} : { SSH_ORIGINAL_COMMAND: command };
  await expectRefusal(argv("ghost"), env, 65, headerLine);
});

test("refuses an undeclared argv client", async () => {
  writeConfig(enabledSandbox());
  await expectRefusal(argv("ghost"), commandEnv(), 65, leaseLine);
});

test("relays the argv identity", async () => {
  writeConfig(enabledSandbox());
  const deps = instrument({ ...commandEnv(), SSH_CLIENT: "ops", SSH_CLIENT_ID: "ops" });
  expect(await runSandboxExec(argv(), deps)).toBe(17);
  expect(deps.stdin).toHaveBeenCalledTimes(1);
  expect(deps.relay).toHaveBeenCalledTimes(1);
  expect(deps.relay).toHaveBeenCalledWith({
    socketPath: join(dir, "c", "run", "dp.sock"),
    clientId: "ci",
    originalCommand: "hello",
    stdin: deps.stdin.mock.results[0]?.value,
    writeOut: deps.writeOut,
    writeErr: deps.writeErr,
  });
  expect(deps.writeErr).not.toHaveBeenCalled();
  expect(deps.writeOut).not.toHaveBeenCalled();
});

// Kills: letting LLAMACTL_AGENT_DIR or HOME pick another agent.yaml and its relay socket.
test("reads agent.yaml from the argv directory and ignores the session environment", async () => {
  writeConfig(enabledSandbox());
  const other = join(dir, "other");
  mkdirSync(other);
  writeConfig(enabledSandbox(join(other, "c")), other);
  const read: PropertyKey[] = [];
  const env = new Proxy<NodeJS.ProcessEnv>(
    { ...commandEnv(), LLAMACTL_AGENT_DIR: other, LLAMACTL_HOME: other, HOME: other },
    {
      get(target, key, receiver): unknown {
        read.push(key);
        return Reflect.get(target, key, receiver) as unknown;
      },
    },
  );
  const deps = instrument(env);
  expect(await runSandboxExec(argv(), deps)).toBe(17);
  expect(deps.relay.mock.calls[0]?.[0].socketPath).toBe(join(dir, "c", "run", "dp.sock"));
  expect(read).toEqual(["SSH_ORIGINAL_COMMAND"]);
});

// Kills: leaving session variables in place for the relay and anything it loads.
test("clears the session environment before it relays", async () => {
  writeConfig(enabledSandbox());
  const env = { ...commandEnv(), HOME: dir, BUN_OPTIONS: "--preload=x", PATH: "/usr/bin" };
  const deps = instrument(env);
  const seen: string[][] = [];
  deps.relay.mockImplementation(() => {
    seen.push(Object.keys(env));
    return Promise.resolve(17);
  });
  expect(await runSandboxExec(argv(), deps)).toBe(17);
  expect(seen).toEqual([[]]);
  expect(deps.relay.mock.calls[0]?.[0].originalCommand).toBe("hello");
});

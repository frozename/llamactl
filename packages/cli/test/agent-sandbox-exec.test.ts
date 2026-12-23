import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  runSandboxExec,
  SANDBOX_EXEC_DISABLED,
  type SandboxExecDeps,
} from "../src/commands/agent-sandbox-exec.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let dir: string;
const commandEnv = { SSH_ORIGINAL_COMMAND: "hello" };
const backendLine = "@@SANDBOX-ERR unavailable Backend unavailable@@\n";
const disabledLine = "@@SANDBOX-ERR unavailable Sandbox disabled@@\n";
const headerLine = "@@SANDBOX-ERR reject Invalid request header@@\n";
const leaseLine = "@@SANDBOX-ERR lease_invalid Invalid lease@@\n";

function digest(): string {
  return randomBytes(32).toString("hex");
}

function enabledSandbox(): Record<string, unknown> {
  const cellRoot = join(dir, "c");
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

function writeConfig(sandbox: unknown): void {
  writeFileSync(
    join(dir, "agent.yaml"),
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
  agentDir: string;
  env: NodeJS.ProcessEnv;
  stdin: ReturnType<typeof mock<SandboxExecDeps["stdin"]>>;
  writeOut: ReturnType<typeof mock<SandboxExecDeps["writeOut"]>>;
  writeErr: ReturnType<typeof mock<SandboxExecDeps["writeErr"]>>;
  relay: ReturnType<typeof mock<SandboxExecDeps["relay"]>>;
} {
  return {
    agentDir: dir,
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

const invalidArgs: [string, string[]][] = [
  ["absent flag", []],
  ["missing value", ["--client"]],
  ["empty inline value", ["--client="]],
  ["space in id", ["--client", "a b"]],
  ["leading dash", ["--client", "-x"]],
  ["overlong id", ["--client", "a".repeat(129)]],
  ["duplicate flag", ["--client", "ci", "--client=ops"]],
  ["extra positional", ["--client", "ci", "ops"]],
  ["directory override", ["--client", "ci", "--dir=elsewhere"]],
];

test.each(invalidArgs)("rejects argv with %s", async (_label, args) => {
  writeConfig(enabledSandbox());
  await expectRefusal(args, commandEnv, 69, backendLine);
});

test("reports an unavailable config", async () => {
  await expectRefusal(["--client", "ci"], commandEnv, 69, backendLine);
});

test("reports an unparseable agent config", async () => {
  writeFileSync(join(dir, "agent.yaml"), "broken: [");
  await expectRefusal(["--client", "ci"], commandEnv, 69, backendLine);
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
    await expectRefusal(["--client", "ci"], {}, 69, disabledLine);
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
  await expectRefusal(["--client", "ghost"], env, 65, headerLine);
});

test("refuses an undeclared argv client", async () => {
  writeConfig(enabledSandbox());
  await expectRefusal(["--client", "ghost"], commandEnv, 65, leaseLine);
});

const validArgs: [string, string[]][] = [
  ["split", ["--client", "ci"]],
  ["inline", ["--client=ci"]],
];

test.each(validArgs)("relays the argv identity from the %s form", async (_label, args) => {
  writeConfig(enabledSandbox());
  const deps = instrument({ ...commandEnv, SSH_CLIENT: "ops", SSH_CLIENT_ID: "ops" });
  expect(await runSandboxExec(args, deps)).toBe(17);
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

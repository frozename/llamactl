// Part of #806: /agent/update and /agent/rollback refuse a restart whose KillMode would kill other processes in the agent cgroup
import type { nodeFacts } from "@llamactl/core";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  type AgentRestartGuardDeps,
  type AgentUpdateOptions,
  handleAgentRollback,
  handleAgentUpdate,
} from "../src/server/agent-update.js";

const BEARER = "agt_test_token_12345";
const TOKEN_HASH = createHash("sha256").update(BEARER).digest("hex");

const STAMPED: nodeFacts.BuildStamp = {
  commit: "e".repeat(40),
  dirty: false,
  builtAt: "2026-11-01T00:00:00.000Z",
  installKind: "compiled",
};

const PID = 4100;
const UNIT_NAME = "llamactl-agent.service";
const USER_CG = "/user.slice/user-1000.slice/user@1000.service/app.slice/llamactl-agent.service";
const SYSTEM_CG = "/system.slice/llamactl-agent.service";
const SCOPE_CG = "/user.slice/user-1000.slice/user@1000.service/app.slice/run-u12.scope";
const USER_SYSTEMCTL_ARGS = ["--user", "show", "-p", "KillMode", "--value", UNIT_NAME];
const SYSTEM_SYSTEMCTL_ARGS = ["show", "-p", "KillMode", "--value", UNIT_NAME];

const ORIGINAL_TEXT = "#!/bin/sh\necho v1\n";
const UPDATED_TEXT = "#!/bin/sh\necho v2-newer\n";
const PREVIOUS_TEXT = "#!/bin/sh\necho v0-previous\n";
const UPDATED_BYTES = new Uint8Array(Buffer.from(UPDATED_TEXT));

let tmp = "";
let selfPath = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "agent-update-killmode-guard-"));
  selfPath = join(tmp, "llamactl-agent");
  writeFileSync(selfPath, ORIGINAL_TEXT);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function postUpdate(body: Uint8Array, opts: { sha?: string; bearer?: string } = {}): Request {
  const sha = opts.sha ?? createHash("sha256").update(body).digest("hex");
  const bearer = opts.bearer ?? BEARER;
  return new Request("http://test/agent/update", {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "x-sha256": sha,
      "content-type": "application/octet-stream",
    },
    body: Uint8Array.from(body),
  });
}

function postRollback(): Request {
  return new Request("http://test/agent/rollback", {
    method: "POST",
    headers: {
      authorization: `Bearer ${BEARER}`,
      "content-type": "application/json",
    },
  });
}

interface GuardInput {
  platform?: NodeJS.Platform;
  pid?: number;
  env?: Record<string, string>;
  cgroup?: string;
  cgroupContent?: string | null;
  procs?: string | null;
  systemctlCode?: number;
  systemctlStdout?: string;
}

function procsPathFor(cgroup: string): string {
  return `/sys/fs/cgroup${cgroup}/cgroup.procs`;
}

interface Guard {
  procsPath: string;
  readFileCalls: string[];
  systemctlCalls: string[][];
  restartGuard: AgentRestartGuardDeps;
}

function makeGuard(input: GuardInput = {}): Guard {
  const cgroup = input.cgroup ?? USER_CG;
  const procsPath = procsPathFor(cgroup);
  const procs = input.procs === undefined ? `${String(PID)}\n` : input.procs;
  const files = new Map<string, string>();
  const cgroupContent = input.cgroupContent === undefined ? `0::${cgroup}\n` : input.cgroupContent;
  if (cgroupContent !== null) files.set("/proc/self/cgroup", cgroupContent);
  if (procs !== null) files.set(procsPath, procs);

  const readFileCalls: string[] = [];
  const systemctlCalls: string[][] = [];
  const systemctlResult = {
    code: input.systemctlCode ?? 0,
    stdout: input.systemctlStdout ?? "process\n",
  };

  return {
    procsPath,
    readFileCalls,
    systemctlCalls,
    restartGuard: {
      platform: input.platform ?? "linux",
      pid: input.pid ?? PID,
      env: input.env ?? { SYSTEMD_EXEC_PID: String(PID) },
      readFile: (path: string): string | null => {
        readFileCalls.push(path);
        return files.get(path) ?? null;
      },
      systemctl: (args: string[]): { code: number; stdout: string } => {
        systemctlCalls.push([...args]);
        return systemctlResult;
      },
    },
  };
}

function updateOptions(guard: Guard): {
  tokenHash: string;
  selfPath: string;
  exitAfter: boolean;
  buildStamp: nodeFacts.BuildStamp;
  restartGuard: AgentRestartGuardDeps;
} {
  return {
    tokenHash: TOKEN_HASH,
    selfPath,
    exitAfter: false,
    buildStamp: STAMPED,
    restartGuard: guard.restartGuard,
  };
}

function rollbackOptions(guard: Guard): {
  tokenHash: string;
  selfPath: string;
  exitAfter: boolean;
  restartGuard: AgentRestartGuardDeps;
} {
  return {
    tokenHash: TOKEN_HASH,
    selfPath,
    exitAfter: false,
    restartGuard: guard.restartGuard,
  };
}

function writePrevious(): void {
  writeFileSync(`${selfPath}.previous`, PREVIOUS_TEXT);
}

async function expectUpdateRefusal(guard: Guard, message: string): Promise<Response> {
  const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ ok: false, message });
  expect(readFileSync(selfPath).toString()).toBe(ORIGINAL_TEXT);
  expect(existsSync(`${selfPath}.previous`)).toBe(false);
  expect(existsSync(join(tmp, ".llamactl-agent.staging"))).toBe(false);
  return res;
}

describe("handleAgentUpdate restart KillMode guard (#806)", () => {
  test("U1: refuses a user-unit update when KillMode=mixed has stray cgroup processes", async () => {
    const guard = makeGuard({
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });
    let watchdogCalls = 0;
    const options: AgentUpdateOptions = {
      ...updateOptions(guard),
      watchdog: { host: "127.0.0.1", port: 1 },
      _spawnWatchdog: () => {
        watchdogCalls += 1;
      },
    };

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), options);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      message:
        "refusing-update: llamactl-agent.service has KillMode=mixed and 2 other process(es) in its cgroup (pid 4242, 4343): restarting the agent would kill them; set KillMode=process on the unit first",
    });
    expect(readFileSync(selfPath).toString()).toBe(ORIGINAL_TEXT);
    expect(existsSync(`${selfPath}.previous`)).toBe(false);
    expect(existsSync(join(tmp, ".llamactl-agent.staging"))).toBe(false);
    expect(watchdogCalls).toBe(0);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
  });

  test("U2: allows KillMode=process without reading cgroup.procs", async () => {
    const guard = makeGuard({ systemctlStdout: "process\n" });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(readFileSync(selfPath).toString()).toBe(UPDATED_TEXT);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
    expect(guard.readFileCalls.includes(guard.procsPath)).toBe(false);
  });

  test("U3: allows KillMode=none with stray cgroup processes without reading cgroup.procs", async () => {
    const guard = makeGuard({ systemctlStdout: "none", procs: "4100\n4242\n" });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(readFileSync(selfPath).toString()).toBe(UPDATED_TEXT);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
    expect(guard.readFileCalls.includes(guard.procsPath)).toBe(false);
  });

  test("U4: allows KillMode=mixed when the agent is alone in its cgroup", async () => {
    const guard = makeGuard({
      systemctlStdout: "mixed",
      procs: "4100\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
    expect(guard.readFileCalls.includes(guard.procsPath)).toBe(true);
  });

  test("U5: refuses a system-unit update when KillMode=control-group has a stray process", async () => {
    const guard = makeGuard({
      cgroup: SYSTEM_CG,
      systemctlStdout: "control-group",
      procs: "4100\n77\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      message:
        "refusing-update: llamactl-agent.service has KillMode=control-group and 1 other process(es) in its cgroup (pid 77): restarting the agent would kill them; set KillMode=process on the unit first",
    });
    expect(readFileSync(selfPath).toString()).toBe(ORIGINAL_TEXT);
    expect(guard.systemctlCalls).toEqual([SYSTEM_SYSTEMCTL_ARGS]);
  });

  test("U6a: refuses when systemctl cannot report a KillMode", async () => {
    const guard = makeGuard({ systemctlCode: 1, systemctlStdout: "" });

    await expectUpdateRefusal(
      guard,
      "refusing-update: systemd reported no KillMode for llamactl-agent.service, so restarting the agent cannot be confirmed to leave its engines running; set KillMode=process on the unit first",
    );
  });

  test("U6c: refuses when systemctl fails even though it printed a KillMode", async () => {
    const guard = makeGuard({ systemctlCode: 1, systemctlStdout: "process\n" });

    await expectUpdateRefusal(
      guard,
      "refusing-update: systemd reported no KillMode for llamactl-agent.service, so restarting the agent cannot be confirmed to leave its engines running; set KillMode=process on the unit first",
    );
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
  });

  test("U6b: refuses when systemctl reports an empty KillMode", async () => {
    const guard = makeGuard({ systemctlCode: 0, systemctlStdout: "\n" });

    await expectUpdateRefusal(
      guard,
      "refusing-update: systemd reported no KillMode for llamactl-agent.service, so restarting the agent cannot be confirmed to leave its engines running; set KillMode=process on the unit first",
    );
  });

  test("U7a: refuses when /proc/self/cgroup cannot be read", async () => {
    const guard = makeGuard({ cgroupContent: null });

    await expectUpdateRefusal(
      guard,
      "refusing-update: this agent runs under systemd but /proc/self/cgroup names no cgroup v2 path, so restarting the agent cannot be confirmed to leave its engines running",
    );
    expect(guard.systemctlCalls).toEqual([]);
  });

  test("U7b: refuses when /proc/self/cgroup names no cgroup v2 path", async () => {
    const guard = makeGuard({ cgroupContent: "12:memory:/foo\n" });

    await expectUpdateRefusal(
      guard,
      "refusing-update: this agent runs under systemd but /proc/self/cgroup names no cgroup v2 path, so restarting the agent cannot be confirmed to leave its engines running",
    );
    expect(guard.systemctlCalls).toEqual([]);
  });

  test("U8: refuses when a mixed unit's cgroup.procs cannot be read", async () => {
    const guard = makeGuard({
      systemctlStdout: "mixed",
      procs: null,
    });

    await expectUpdateRefusal(
      guard,
      `refusing-update: llamactl-agent.service has KillMode=mixed and its cgroup ${USER_CG} cannot be read, so restarting the agent cannot be confirmed to leave its engines running; set KillMode=process on the unit first`,
    );
  });
});

describe("handleAgentRollback restart KillMode guard (#806)", () => {
  test("R1: refuses rollback when KillMode=mixed has stray cgroup processes", async () => {
    writePrevious();
    const guard = makeGuard({
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });

    const res = handleAgentRollback(postRollback(), rollbackOptions(guard));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      message:
        "refusing-rollback: llamactl-agent.service has KillMode=mixed and 2 other process(es) in its cgroup (pid 4242, 4343): restarting the agent would kill them; set KillMode=process on the unit first",
    });
    expect(readFileSync(selfPath).toString()).toBe(ORIGINAL_TEXT);
    expect(readFileSync(`${selfPath}.previous`).toString()).toBe(PREVIOUS_TEXT);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
  });

  test("R2: allows rollback when KillMode=process", () => {
    writePrevious();
    const guard = makeGuard({ systemctlStdout: "process\n" });

    const res = handleAgentRollback(postRollback(), rollbackOptions(guard));

    expect(res.status).toBe(200);
    expect(readFileSync(selfPath).toString()).toBe(PREVIOUS_TEXT);
    expect(readFileSync(`${selfPath}.previous`).toString()).toBe(ORIGINAL_TEXT);
    expect(guard.systemctlCalls).toEqual([USER_SYSTEMCTL_ARGS]);
  });
});

describe("restart KillMode guard gates (#806)", () => {
  test("G1: does not inspect systemd state on darwin", async () => {
    const guard = makeGuard({
      platform: "darwin",
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(guard.systemctlCalls).toEqual([]);
    expect(guard.readFileCalls).toEqual([]);
  });

  test("G2: does not inspect systemd state when SYSTEMD_EXEC_PID is absent", async () => {
    const guard = makeGuard({
      env: {},
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(guard.systemctlCalls).toEqual([]);
    expect(guard.readFileCalls).toEqual([]);
  });

  test("G3: does not inspect systemd state when SYSTEMD_EXEC_PID names another process", async () => {
    const guard = makeGuard({
      env: { SYSTEMD_EXEC_PID: "999" },
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(guard.systemctlCalls).toEqual([]);
    expect(guard.readFileCalls).toEqual([]);
  });

  test("G4: does not inspect a scope cgroup as a service unit", async () => {
    const guard = makeGuard({
      cgroup: SCOPE_CG,
      systemctlStdout: "mixed\n",
      procs: "4100\n4242\n4343\n",
    });

    const res = await handleAgentUpdate(postUpdate(UPDATED_BYTES), updateOptions(guard));

    expect(res.status).toBe(200);
    expect(guard.systemctlCalls).toEqual([]);
    expect(guard.readFileCalls.every((path) => path === "/proc/self/cgroup")).toBe(true);
  });
});

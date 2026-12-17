// Part of #806: deploy-node --kill-mode=mixed tells the operator about the install script's not-require engine-scope warning
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateInstallScript } from "../../remote/src/server/install-script.js";
import { runDeployNode } from "../src/commands/deploy.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

function captureStreams<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stdout: string;
  stderr: string;
}> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origOut = process.stdout.write;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origErr = process.stderr.write;
  let stdout = "";
  let stderr = "";
  process.stdout.write = (chunk: unknown): true => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  process.stderr.write = (chunk: unknown): true => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    });
}

const CENTRAL_URL = "https://central.test:7843";
const originalEnv = { ...process.env };
let agentDir = "";

beforeEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  agentDir = mkdtempSync(join(tmpdir(), "llamactl-deploy-node-kill-mode-"));
  process.env["LLAMACTL_AGENT_DIR"] = agentDir;
});

afterEach(() => {
  if (agentDir) rmSync(agentDir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
});

function deployWithKillMode(killMode: string): Promise<{
  result: number;
  stdout: string;
  stderr: string;
}> {
  return captureStreams(() =>
    runDeployNode(["n1", `--central-url=${CENTRAL_URL}`, `--kill-mode=${killMode}`]),
  );
}

function flat(s: string): string {
  return s.replaceAll(/\s+/g, " ");
}

const MIXED = generateInstallScript({
  token: "t",
  centralUrl: "https://c.lan",
  nodeName: "n1",
  killMode: "mixed",
});

describe("deploy-node — --kill-mode=mixed require-scope warning note", () => {
  test("mixed note says the warning follows the first-check refusals and fires unless the scope is exactly require", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "Once its first-check refusals pass, it warns, without refusing, unless LLAMACTL_ENGINE_SCOPE resolves to exactly require",
    );
  });

  test("mixed note says a fresh node's drop-in is not read", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "It reads drop-ins only for a unit systemd has already loaded, so on a fresh node it warns even when a drop-in already sets Environment=LLAMACTL_ENGINE_SCOPE=require",
    );
  });

  test("mixed note names the manager environment as read either way", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "the systemd user manager environment (systemctl --user set-environment LLAMACTL_ENGINE_SCOPE=require) is read either way",
    );
  });

  test("--help names the not-require warning for --kill-mode", async () => {
    const { result, stdout } = await captureStreams(() => runDeployNode(["--help"]));

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "It warns, without refusing, unless the scope it resolves is exactly LLAMACTL_ENGINE_SCOPE=require",
    );
  });

  test("process and default output never mention require", async () => {
    const explicit = await deployWithKillMode("process");
    const implicit = await captureStreams(() =>
      runDeployNode(["n1", `--central-url=${CENTRAL_URL}`]),
    );

    expect(explicit.result).toBe(0);
    expect(implicit.result).toBe(0);
    expect(explicit.stdout).not.toContain("LLAMACTL_ENGINE_SCOPE=require");
    expect(implicit.stdout).not.toContain("LLAMACTL_ENGINE_SCOPE=require");
  });

  test("the rendered mixed script reads drop-ins only for a loaded unit", () => {
    const lines = MIXED.split("\n");
    const i = lines.findIndex((l) => l.trim().startsWith("KM_DROPINS=$(printf"));

    expect(i).toBeGreaterThan(0);
    expect(lines[i - 1]!.trim()).toBe('if [ "$LLAMACTL_KM_LOAD" = "loaded" ]; then');
  });

  test("the rendered mixed script reads the manager environment outside the loaded gate", () => {
    const lines = MIXED.split("\n");
    const j = lines.findIndex((l) =>
      l.trim().startsWith("KM_MENV=$(systemctl --user show-environment"),
    );

    expect(j).toBeGreaterThan(0);
    expect(lines[j - 1]!.trim()).toBe('if [ "$KM_SHOW_OK" = 1 ]; then');
  });

  test("the warning follows the first-check cgroup refusal and precedes the pre-write re-check", () => {
    const w = MIXED.indexOf(
      "llamactl install-agent: warning: KillMode=mixed with LLAMACTL_ENGINE_SCOPE",
    );
    const c = MIXED.indexOf("other process(es) in its cgroup");
    const r = MIXED.indexOf("# Re-check the cgroup guard right before the unit write");

    expect(w).toBeGreaterThan(c);
    expect(c).toBeGreaterThanOrEqual(0);
    expect(r).toBeGreaterThan(w);
    expect(MIXED.indexOf("warning: KillMode=mixed", r)).toBe(-1);
    expect(MIXED).toContain(
      "Environment=LLAMACTL_ENGINE_SCOPE=require in a llamactl-agent.service drop-in",
    );
    expect(
      generateInstallScript({
        token: "t",
        centralUrl: "https://c.lan",
        nodeName: "n1",
        killMode: "process",
      }),
    ).not.toContain("warning: KillMode=mixed");
  });
});

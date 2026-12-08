import { bootstrapTokens } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  generateInstallScript,
  handleInstallScript,
} from "../../remote/src/server/install-script.js";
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

function printedInstallUrl(stdout: string): { raw: string; url: URL } {
  const match = /curl -fsSL '([^']+)' \| sh/.exec(stdout);
  expect(match).not.toBeNull();
  const raw = match![1]!;
  return { raw, url: new URL(raw) };
}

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

function expectNoTokenMinted(): void {
  expect(bootstrapTokens.listBootstrapTokens(join(agentDir, "bootstrap-tokens"))).toHaveLength(0);
}

describe("deploy-node — --kill-mode", () => {
  test("passes killMode=mixed through to the install URL", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    const { url } = printedInstallUrl(stdout);
    expect(url.pathname).toBe("/install-agent.sh");
    expect(url.searchParams.get("killMode")).toBe("mixed");
    expect(url.searchParams.get("token")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(stdout).toContain("KillMode=mixed");
  });

  test("omits killMode for process and keeps the one-liner byte-compatible", async () => {
    const { result, stdout } = await deployWithKillMode("process");

    expect(result).toBe(0);
    const { raw, url } = printedInstallUrl(stdout);
    expect(url.searchParams.has("killMode")).toBe(false);
    const token = url.searchParams.get("token");
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(raw).toBe(`${CENTRAL_URL}/install-agent.sh?token=${token ?? ""}`);
  });

  test("rejects an unknown kill mode before minting a token", async () => {
    const { result, stdout, stderr } = await deployWithKillMode("bogus");

    expect(result).toBe(1);
    expect(stderr).toContain("deploy-node: --kill-mode must be process|mixed (got bogus)");
    expect(stdout).not.toContain("curl -fsSL");
    expectNoTokenMinted();
  });

  test("rejects an empty kill mode before minting a token", async () => {
    const { result, stdout, stderr } = await deployWithKillMode("");

    expect(result).toBe(1);
    expect(stderr).toContain("deploy-node: --kill-mode must be process|mixed (got )");
    expect(stdout).not.toContain("curl -fsSL");
    expectNoTokenMinted();
  });

  test("--help documents --kill-mode", async () => {
    const { result, stdout } = await captureStreams(() => runDeployNode(["--help"]));

    expect(result).toBe(0);
    expect(stdout).toContain("--kill-mode=process|mixed");
  });

  test("mixed note names the cgroup-unreadable refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain("or that cgroup cannot be read");
  });

  test("mixed note names the drop-in LLAMACTL_ENGINE_SCOPE=off refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "drop-ins (their Environment= settings or the EnvironmentFile= files they name) leave LLAMACTL_ENGINE_SCOPE=off",
    );
  });

  test("mixed note names the unresolvable EnvironmentFile specifier refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "a drop-in EnvironmentFile= path has a systemd specifier it cannot resolve",
    );
  });

  test("mixed note names the failed manager environment read", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "the systemd user manager environment sets LLAMACTL_ENGINE_SCOPE=off or cannot be read",
    );
  });

  test("mixed note names the manager environment refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "the systemd user manager environment sets LLAMACTL_ENGINE_SCOPE=off",
    );
  });

  test("mixed note names the unreadable drop-in refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain("a drop-in systemd lists cannot be read");
  });

  test("mixed note names the fail-closed re-check before the unit write", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(flat(stdout)).toContain(
      "a unit loaded at its first check cannot be re-read right before the unit write",
    );
  });

  test("mixed note no longer claims the cgroup is the only refusal", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    expect(stdout).not.toContain("refuses only while");
  });

  test("--help names the drop-in refusal for --kill-mode", async () => {
    const { result, stdout } = await captureStreams(() => runDeployNode(["--help"]));

    expect(result).toBe(0);
    expect(flat(stdout)).toContain("leave LLAMACTL_ENGINE_SCOPE=off");
  });

  test("--help names the manager environment refusal for --kill-mode", async () => {
    const { result, stdout } = await captureStreams(() => runDeployNode(["--help"]));

    expect(result).toBe(0);
    expect(flat(stdout)).toContain("or the systemd user manager environment sets it off");
  });

  test("install script round-trips mixed and default process kill modes", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    const { url } = printedInstallUrl(stdout);
    const bootstrapTokensDir = join(agentDir, "bootstrap-tokens");
    const mixedResponse = handleInstallScript(new Request(url.href), { bootstrapTokensDir });
    expect(mixedResponse.status).toBe(200);
    expect(await mixedResponse.text()).toContain("KillMode=mixed");

    const processUrl = new URL(url.href);
    processUrl.searchParams.delete("killMode");
    const processResponse = handleInstallScript(new Request(processUrl.href), {
      bootstrapTokensDir,
    });
    expect(processResponse.status).toBe(200);
    expect(await processResponse.text()).toContain("KillMode=process");
  });

  test("default stdout renders exactly as before --kill-mode existed", async () => {
    const { result, stdout } = await captureStreams(() =>
      runDeployNode(["n1", `--central-url=${CENTRAL_URL}`]),
    );

    expect(result).toBe(0);
    const normalized = stdout
      .replace(/token=[A-Za-z0-9_-]+/, "token=<TOKEN>")
      .replace(/^Expires: .*$/m, "Expires: <EXPIRY>");
    expect(normalized).toBe(
      `Bootstrap token minted for node 'n1'.\n` +
        `Expires: <EXPIRY>\n` +
        `\n` +
        `On the target host, run:\n` +
        `  curl -fsSL '${CENTRAL_URL}/install-agent.sh?token=<TOKEN>' | sh\n` +
        `\n` +
        `The token is single-use and never redisplayed — re-run this command if the install is delayed.\n`,
    );
  });

  test("--kill-mode=process renders the same stdout as the default", async () => {
    const normalize = (out: string): string =>
      out.replace(/token=[A-Za-z0-9_-]+/, "token=<TOKEN>").replace(/^Expires: .*$/m, "Expires:");
    const explicit = await deployWithKillMode("process");
    const implicit = await captureStreams(() =>
      runDeployNode(["n2", `--central-url=${CENTRAL_URL}`]),
    );

    expect(normalize(explicit.stdout).replace("'n1'", "'n2'")).toBe(normalize(implicit.stdout));
  });

  test("--kill-mode=mixed puts the note after a blank line below the one-liner", async () => {
    const { result, stdout } = await deployWithKillMode("mixed");

    expect(result).toBe(0);
    const normalized = stdout
      .replace(/token=[A-Za-z0-9_-]+/, "token=<TOKEN>")
      .replace(/^Expires: .*$/m, "Expires: <EXPIRY>");
    expect(normalized).toBe(
      `Bootstrap token minted for node 'n1'.\n` +
        `Expires: <EXPIRY>\n` +
        `\n` +
        `On the target host, run:\n` +
        `  curl -fsSL '${CENTRAL_URL}/install-agent.sh?token=<TOKEN>&killMode=mixed' | sh\n` +
        `\n` +
        `  (KillMode=mixed: an agent restart kills every process in the agent's cgroup, so engines survive only if each runs in its own systemd scope;\n` +
        `   an engine spawned inside the agent cgroup (no user bus, LLAMACTL_ENGINE_SCOPE=off, or a failed scope setup) is still killed. The install script\n` +
        `   refuses while other processes already share an existing unit's cgroup or that cgroup cannot be read, while the unit's drop-ins (their Environment=\n` +
        `   settings or the EnvironmentFile= files they name) leave LLAMACTL_ENGINE_SCOPE=off, while a drop-in EnvironmentFile= path has a systemd specifier\n` +
        `   it cannot resolve, while the systemd user manager environment sets LLAMACTL_ENGINE_SCOPE=off or cannot be read, while a drop-in systemd lists\n` +
        `   cannot be read, and when a unit loaded at its first check cannot be re-read right before the unit write. Once its first-check refusals pass, it\n` +
        `   warns, without refusing, unless LLAMACTL_ENGINE_SCOPE resolves to exactly require. It reads drop-ins only for a unit systemd has already loaded,\n` +
        `   so on a fresh node it warns even when a drop-in already sets Environment=LLAMACTL_ENGINE_SCOPE=require; the systemd user manager environment\n` +
        `   (systemctl --user set-environment LLAMACTL_ENGINE_SCOPE=require) is read either way. systemd (Linux) installs only; no effect on macOS launchd.)\n` +
        `The token is single-use and never redisplayed — re-run this command if the install is delayed.\n`,
    );
  });

  test("every refusal the mixed note names is in the rendered install script", () => {
    const script = generateInstallScript({
      token: "t",
      centralUrl: "https://c.lan",
      nodeName: "n1",
      killMode: "mixed",
    });

    for (const expected of [
      "refusing KillMode=mixed: cannot read drop-in",
      "LLAMACTL_ENGINE_SCOPE=off (set by drop-in",
      "LLAMACTL_ENGINE_SCOPE=off (set by EnvironmentFile",
      "cannot resolve the systemd specifiers in EnvironmentFile",
      "systemd user manager environment",
      "systemctl --user show-environment failed",
      "cgroup.procs",
      "other process(es) in its cgroup",
      "could not re-read",
    ]) {
      expect(script).toContain(expected);
    }
  });

  test("--help aligns the --kill-mode description with the other flags", async () => {
    const { stdout } = await captureStreams(() => runDeployNode(["--help"]));
    const lines = stdout.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("  --kill-mode=process|mixed"));
    expect(idx).toBeGreaterThanOrEqual(0);
    const ttl = lines.find((l) => l.startsWith("  --ttl="))!;
    const column = ttl.indexOf("Token lifetime");
    expect(lines[idx]!.trimEnd()).toBe("  --kill-mode=process|mixed");
    expect(lines[idx + 1]!.indexOf("systemd KillMode")).toBe(column);
  });

  test("back-compat: no --kill-mode flag keeps the URL free of killMode", async () => {
    const { result, stdout } = await captureStreams(() =>
      runDeployNode(["n1", `--central-url=${CENTRAL_URL}`]),
    );

    expect(result).toBe(0);
    const { url } = printedInstallUrl(stdout);
    expect(url.searchParams.has("killMode")).toBe(false);
  });
});

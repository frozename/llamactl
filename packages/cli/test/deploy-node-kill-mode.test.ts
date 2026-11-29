import { bootstrapTokens } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleInstallScript } from "../../remote/src/server/install-script.js";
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
        `   refuses only while other processes already share an existing unit's cgroup. systemd (Linux) installs only; no effect on macOS launchd.)\n` +
        `The token is single-use and never redisplayed — re-run this command if the install is delayed.\n`,
    );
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

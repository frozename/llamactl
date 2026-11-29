import { agentConfig } from "@llamactl/remote";
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildServeOptions,
  parseServeFlags,
  type ServeFlags,
  type ServeWiring,
  validateServeWiring,
} from "../src/commands/agent.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const scopeWarning = (v: string): string =>
  `warning: LLAMACTL_ENGINE_SCOPE=${JSON.stringify(v)} is not "off", "on" or "require"; treating it as on, so a Linux engine launch that cannot establish a systemd scope falls back to a direct spawn inside the agent cgroup\n`;
const LEASES_OFF =
  "warning: LLAMACTL_RESIDENCY_SESSION_IDLE_MS is set but LLAMACTL_RESIDENCY_LEASES is off; no session registry is installed, so bound sessions do not block unloads\n";

const dirs: string[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-serve-engine-scope-warning-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function parseFlags(dir: string): ServeFlags {
  const parsed = parseServeFlags([`--dir=${dir}`]);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

function expectValidWiring(wiring: ServeWiring | { error: string }): asserts wiring is ServeWiring {
  expect("error" in wiring).toBe(false);
  if ("error" in wiring) throw new Error("validateServeWiring returned an error");
}

function warningsFor(env: Record<string, string>): string[] {
  const parsed = parseFlags(freshDir());
  const warnings: string[] = [];
  const wiring = validateServeWiring(parsed, {
    env,
    warn: (message) => {
      warnings.push(message);
    },
  });
  expectValidWiring(wiring);
  expect(wiring.tunnelCentralOn).toBe(false);
  return warnings;
}

const idleWiring = {
  dialUrl: undefined,
  dialBearer: undefined,
  tunnelCentralOn: false,
  tunnelCentralBearer: undefined,
};

function seedConfig(dir: string): agentConfig.AgentConfig {
  const config: agentConfig.AgentConfig = {
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    bindHost: "127.0.0.1",
    port: 7843,
    certPath: join(dir, "agent.crt"),
    keyPath: join(dir, "agent.key"),
    tokenHash: "a".repeat(64),
    fingerprint: `sha256:${"b".repeat(64)}`,
  };
  agentConfig.saveAgentConfig(config, join(dir, "agent.yaml"));
  return agentConfig.loadAgentConfig(join(dir, "agent.yaml"));
}

describe("agent serve engine-scope config warnings (#806)", () => {
  test.each([
    "required",
    "REQUIRE",
    "Require",
    " require",
    "require\n",
    "OFF",
    "Off",
    "1",
    "true",
    "scoped",
  ] as const)(
    "R1: unrecognized engine-scope value %s warns about direct-spawn fallback",
    (value) => {
      expect(warningsFor({ LLAMACTL_ENGINE_SCOPE: value })).toEqual([scopeWarning(value)]);
    },
  );

  test("R2: engine-scope warning precedes the session-idle leases warning", async () => {
    const dir = freshDir();
    const config = seedConfig(dir);
    // Readable invalid TLS files let the CLI emit both warnings without listening.
    await Bun.write(config.certPath, "invalid fixture certificate");
    await Bun.write(config.keyPath, "invalid fixture key");
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/bin.ts"), "agent", "serve", `--dir=${dir}`],
      {
        env: {
          ...process.env,
          LLAMACTL_ENGINE_SCOPE: "required",
          LLAMACTL_MANAGED_RESIDENCY: "0",
          LLAMACTL_RESIDENCY_LEASES: "0",
          LLAMACTL_RESIDENCY_SESSION_IDLE_MS: "60000",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    const warnings = stderr.match(
      /^warning: LLAMACTL_(?:ENGINE_SCOPE|RESIDENCY_SESSION_IDLE_MS).*\n/gm,
    );
    expect(warnings).toEqual([scopeWarning("required"), LEASES_OFF]);
  });

  test.each([undefined, "", "on", "off", "require"] as const)(
    "G1: recognized or absent engine-scope value %s is quiet",
    (value) => {
      expect(warningsFor(value === undefined ? {} : { LLAMACTL_ENGINE_SCOPE: value })).toEqual([]);
    },
  );

  test("G2: the warning does not change engine-scope behaviour", () => {
    const dir = freshDir();
    const cfg = seedConfig(dir);
    const parsed = parseFlags(dir);

    const fallback = buildServeOptions(parsed, cfg, idleWiring, "node", {
      LLAMACTL_ENGINE_SCOPE: "required",
    });
    expect(fallback.engineScope).toBe(true);

    const required = buildServeOptions(parsed, cfg, idleWiring, "node", {
      LLAMACTL_ENGINE_SCOPE: "require",
    });
    expect(required.engineScope).toBe("require");
  });
});

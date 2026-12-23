import type { agentConfig } from "@llamactl/remote";

import { afterAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import {
  buildServeOptions,
  parseServeFlags,
  type ServeWiring,
  validateServeWiring,
} from "../src/commands/agent.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const CONFIG: agentConfig.AgentConfig = {
  apiVersion: "llamactl/v1",
  kind: "AgentConfig",
  bindHost: "127.0.0.1",
  port: 7843,
  certPath: "/etc/llamactl/agent.crt",
  keyPath: "/etc/llamactl/agent.key",
  tokenHash: "a".repeat(64),
  fingerprint: `sha256:${"b".repeat(64)}`,
};

function serveOptions(): { dir: string; options: ReturnType<typeof buildServeOptions> } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-serve-sandbox-block-"));
  dirs.push(dir);
  const parsed = parseServeFlags([`--dir=${dir}`]);
  if ("error" in parsed) throw new Error(parsed.error);
  const wiring: ServeWiring | { error: string } = validateServeWiring(parsed, { env: {} });
  if ("error" in wiring) throw new Error(wiring.error);
  return { dir, options: buildServeOptions(parsed, CONFIG, wiring, "fixture", {}) };
}

// Kills: serve wiring that leaves the sandbox unable to tell a failed read from a disable.
test("serve reads the sandbox settings and the sandbox block from one agent.yaml", () => {
  const { dir, options } = serveOptions();
  const path = join(dir, "agent.yaml");
  writeFileSync(path, "sandbox: [\n");
  expect(options.sandbox?.()).toEqual({ enabled: false });
  expect(options.sandboxBlock?.()).toBeUndefined();
  writeFileSync(path, stringify({ ...CONFIG, sandbox: { enabled: false } }));
  expect(options.sandbox?.()).toEqual({ enabled: false });
  expect(options.sandboxBlock?.()).toEqual({ enabled: false });
});

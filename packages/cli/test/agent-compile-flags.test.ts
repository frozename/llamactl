import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_COMPILE_FLAGS, buildAgentBinary } from "../src/commands/artifacts.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

// Kills: drop-flags
test("buildAgentBinary puts both autoload flags immediately after --compile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-agent-compile-flags-"));
  const spawnCalls: string[][] = [];
  try {
    const result = await buildAgentBinary({
      target: "linux-x64",
      src: join(dir, "bin.ts"),
      dir,
      deps: {
        buildBun: () => ({ path: "fake-bun", version: "1.4.3" }),
        exec: (_file, args) => (args.includes("rev-parse") ? "a".repeat(40) : ""),
        spawn: (cmd) => {
          spawnCalls.push(cmd);
          // Stop at argv capture before the build can publish any artifacts.
          return Promise.resolve(1);
        },
      },
    });

    expect(result.code).toBe(1);
    expect(spawnCalls.map((cmd) => cmd.slice(1, 5))).toEqual([
      ["build", "--compile", ...AGENT_COMPILE_FLAGS],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

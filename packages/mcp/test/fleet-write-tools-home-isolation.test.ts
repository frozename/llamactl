// Bun caches os.homedir() at process start, so this guard runs the suite in a
// child with HOME already set; changing process.env.HOME in-process cannot
// exercise the same path resolution.

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, rmSync } from "../src/safe-fs.js";

test("fleet-write-tools.test.ts leaves a fresh HOME without a .llamactl dir (audit writes stay in a temp LLAMACTL_FLEET_DIR)", async () => {
  const home = mkdtempSync(join(tmpdir(), "llamactl-mcp-home-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env["LLAMACTL_FLEET_DIR"];
    delete env["DEV_STORAGE"];

    const child = Bun.spawn([process.execPath, "test", "./test/fleet-write-tools.test.ts"], {
      cwd: join(import.meta.dir, ".."),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdoutPromise = new Response(child.stdout).text();
    const stderrPromise = new Response(child.stderr).text();
    const exitCode = await child.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);

    expect({
      exitCode,
      leaked: existsSync(join(home, ".llamactl")),
      ...(exitCode !== 0
        ? {
            stdout: stdout.slice(-2000),
            stderr: stderr.slice(-4000),
          }
        : {}),
    }).toEqual({ exitCode: 0, leaked: false });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

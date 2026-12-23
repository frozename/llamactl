import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runServiceLifecycle } from "../src/infra/services.js";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

describe("runServiceLifecycle output caps", () => {
  let home = "";
  let savedPath: string | undefined;
  let shimDirs: string[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "llamactl-infra-svc-cap-"));
    savedPath = process.env["PATH"];
    shimDirs = [];
  });

  afterEach(() => {
    if (savedPath === undefined) {
      Reflect.deleteProperty(process.env, "PATH");
    } else {
      process.env["PATH"] = savedPath;
    }
    for (const shimDir of shimDirs) {
      rmSync(shimDir, { recursive: true, force: true });
    }
    rmSync(home, { recursive: true, force: true });
  });

  function installShim(name: string, script: string): void {
    const shimDir = mkdtempSync(join(tmpdir(), "llamactl-infra-svc-cap-shim-"));
    shimDirs.push(shimDir);
    const shimPath = join(shimDir, name);
    writeFileSync(shimPath, script);
    chmodSync(shimPath, 0o755);
    process.env["PATH"] = `${shimDir}:${savedPath ?? ""}`;
  }

  // Part of #367
  test("retains at most 64 KiB of a lifecycle command's stdout and stderr", async () => {
    installShim(
      "systemctl",
      "#!/bin/sh\nprintf 'FAKE-SVC-OUT\\n'\nhead -c 2097152 /dev/zero | tr '\\0' 'o'\nprintf 'FAKE-SVC-ERR\\n' >&2\nhead -c 2097152 /dev/zero | tr '\\0' 'e' >&2\nexit 3\n",
    );

    const outcome = await runServiceLifecycle({
      pkg: "capprobe",
      action: "status",
      host: "linux",
      env: { HOME: home },
    }).then(
      (r) => ({ settled: "ok" as const, r }),
      (e: unknown) => ({ settled: "rejected" as const, e: String(e) }),
    );
    expect(outcome.settled).toBe("ok");
    if (outcome.settled !== "ok") return;
    const result = outcome.r;

    expect(result.code).toBe(3);
    expect(result.host).toBe("linux");
    expect(result.cmd).toEqual([
      "systemctl",
      "--user",
      "is-active",
      "llamactl-infra-capprobe.service",
    ]);
    expect(result.stdout.startsWith("FAKE-SVC-OUT")).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64 * 1024);
    expect(result.stderr.startsWith("FAKE-SVC-ERR")).toBe(true);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64 * 1024);
  });

  // Part of #367
  test("keeps a short lifecycle reply whole", async () => {
    installShim("systemctl", "#!/bin/sh\nprintf 'active\\n'\nprintf 'svc-warn\\n' >&2\nexit 0\n");

    const outcome = await runServiceLifecycle({
      pkg: "capprobe",
      action: "status",
      host: "linux",
      env: { HOME: home },
    }).then(
      (r) => ({ settled: "ok" as const, r }),
      (e: unknown) => ({ settled: "rejected" as const, e: String(e) }),
    );
    expect(outcome.settled).toBe("ok");
    if (outcome.settled !== "ok") return;
    const result = outcome.r;

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("active\n");
    expect(result.stderr).toBe("svc-warn\n");
  });
});

import * as cellBackends from "@cell/backends";
import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { resolveHelperEntry } from "../src/sandbox/helper-entry.js";
import { createSandboxService } from "../src/sandbox/node.js";

const compiled = { main: "/$bunfs/root/agent", execPath: process.execPath };
const source = { main: "/checkout/packages/cli/src/bin.ts", execPath: process.execPath };

test("an explicit helper entry wins in a compiled runtime", () => {
  const configured = { executable: "/sandbox/bun", script: "/sandbox/agent.js" };
  expect(resolveHelperEntry(configured, compiled)).toBe(configured);
});

test("a compiled runtime uses its executable without a script", () => {
  expect(resolveHelperEntry(undefined, compiled)).toStrictEqual({ executable: process.execPath });
});

test("a source runtime uses the backend's default helper launcher", () => {
  expect(resolveHelperEntry(undefined, source)).toBeUndefined();
});

// Kills: default-main
test("the default runtime uses the backend's source launcher under bun test", () => {
  expect(resolveHelperEntry(undefined)).toBeUndefined();
});

// Kills: default-execpath
test("the default runtime uses process.execPath when the compiled argv starts with bun", () => {
  const main = Bun.main;
  const originalArgv = Bun.argv.splice(0, 1, "bun");
  try {
    expect(Reflect.set(Bun, "main", compiled.main)).toBe(true);
    expect(resolveHelperEntry(undefined)).toStrictEqual({ executable: process.execPath });
  } finally {
    Reflect.set(Bun, "main", main);
    Bun.argv.splice(0, 1, ...originalArgv);
  }
});

test("sandbox service passes the compiled helper entry to the Linux backend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-helper-"));
  const backends = spyOn(cellBackends, "backendsForPlatform").mockReturnValue([]);
  try {
    const { settings } = resolveSandboxBlock(
      {
        enabled: true,
        cellRoot: dir,
        imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
        leaseDatabasePath: join(dir, "leases.sqlite"),
        execTokenKeyFile: join(dir, "exec.key"),
        pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
        admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
        clients: [{ id: "ci", tokenHash: randomBytes(32).toString("hex") }],
        dataPlane: [
          {
            flavour: "linux-container",
            host: "worker.example",
            port: 22,
            user: "cell",
            hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
          },
        ],
      },
      [],
    );
    if (!settings.enabled) {
      throw new Error("invalid fixture settings");
    }
    writeFileSync(settings.execTokenKeyFile, randomBytes(32), { mode: 0o600 });
    const started = await createSandboxService({
      settings,
      liveSettings: () => settings,
      liveClients: () => settings.clients,
      nodeName: "fixture",
      platform: "linux",
      runtime: compiled,
      listContainerNames: () => [],
    });
    try {
      expect(backends).toHaveBeenCalledTimes(1);
      const call = backends.mock.calls[0];
      expect(call?.[0]).toBe("linux");
      expect(call?.[1].helperEntry).toStrictEqual({ executable: process.execPath });
    } finally {
      await started.close();
    }
  } finally {
    backends.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

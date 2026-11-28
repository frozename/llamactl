import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, mutateConfig, saveConfig, upsertNode } from "../../src/config/kubeconfig.js";
import { type Config, freshConfig } from "../../src/config/schema.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

/**
 * Concurrency + atomicity pins for the kubeconfig read-modify-write
 * path. Before the mutex + atomic-write landed, a racing CLI and
 * daemon could each load the same baseline, mutate independently, and
 * whichever `saveConfig` fired second silently erased the other's
 * write. A separate class of bugs — non-atomic writes — let readers
 * see zero-length or half-serialized YAML mid-save.
 */

let tmp = "";
let cfgPath = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-kcfg-mutex-"));
  cfgPath = join(tmp, "config");
  saveConfig(freshConfig(), cfgPath);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("mutateConfig — cross-process concurrency", () => {
  test("two subprocesses racing on the same config both persist their node (no lost write)", async () => {
    const script = `
      import { mutateConfig, upsertNode } from "${resolveKubeconfigModule()}";
      const [nodeName, endpoint] = process.argv.slice(2);
      mutateConfig(process.env.CFG_PATH, (cfg) =>
        upsertNode(cfg, "home", { name: nodeName, endpoint }),
      );
    `;
    const scriptPath = join(tmp, "mutator.mjs");
    writeFileSync(scriptPath, script);

    // Fire both simultaneously; whichever loses the initial lock race
    // must wait for the winner to release, then re-read + write the
    // superset. Both nodes surviving proves neither snapshot was
    // stale-clobbered.
    const p1 = Bun.spawn({
      cmd: ["bun", "run", scriptPath, "raceA", "https://a.lan:7843"],
      env: { ...process.env, CFG_PATH: cfgPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const p2 = Bun.spawn({
      cmd: ["bun", "run", scriptPath, "raceB", "https://b.lan:7843"],
      env: { ...process.env, CFG_PATH: cfgPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
    if (c1 !== 0 || c2 !== 0) {
      const stderr1 = await new Response(p1.stderr).text();
      const stderr2 = await new Response(p2.stderr).text();
      throw new Error(
        `subprocess failed: c1=${String(c1)} c2=${String(c2)}\n${stderr1}\n---\n${stderr2}`,
      );
    }

    const cfg = loadConfig(cfgPath);
    const names = cfg.clusters
      .find((c) => c.name === "home")!
      .nodes.map((n) => n.name)
      .sort();
    expect(names).toContain("raceA");
    expect(names).toContain("raceB");
  }, 15_000);

  test("concurrent subprocesses reaping the same stale lock all persist their node", async () => {
    // A start barrier aligns every child's mutateConfig call to the same
    // instant: all of them read the stale pidfile, decide it is dead, and
    // race to rename it away. Without the barrier, bun startup jitter
    // scatters entry over ~100ms and the losing reaper's rename almost
    // never lands on the winner's freshly planted live lock — which is
    // exactly the interleaving that used to drop a write.
    const script = `
      import { existsSync } from "node:fs";
      import { mutateConfig, upsertNode } from "${resolveKubeconfigModule()}";
      const [nodeName, endpoint] = process.argv.slice(2);
      const go = process.env.GO_PATH;
      const deadline = Date.now() + 10_000;
      while (!existsSync(go) && Date.now() < deadline) {}
      mutateConfig(process.env.CFG_PATH, (cfg) =>
        upsertNode(cfg, "home", { name: nodeName, endpoint }),
      );
    `;
    const scriptPath = join(tmp, "mutator-stale.mjs");
    writeFileSync(scriptPath, script);
    const lockPath = `${cfgPath}.lock`;
    const rounds = 12;
    const children = 4;
    for (let i = 0; i < rounds; i++) {
      writeFileSync(lockPath, "2147483000");
      const goPath = join(tmp, `go-${String(i)}`);
      const procs = Array.from({ length: children }, (_, k) =>
        Bun.spawn({
          cmd: [
            "bun",
            "run",
            scriptPath,
            `stale-${String(i)}-${String(k)}`,
            `https://n-${String(i)}-${String(k)}.lan:7843`,
          ],
          env: { ...process.env, CFG_PATH: cfgPath, GO_PATH: goPath },
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      writeFileSync(goPath, "go");
      // Watchdog: every child's critical path is bounded (barrier 10s +
      // lock acquire ~2s + loss retries), so a child still running after
      // 15s is wedged outside the protocol — kill the round and surface
      // diagnostics instead of stalling the suite silently.
      let wedged = -1;
      const watchdog = setTimeout(() => {
        wedged = procs.findIndex((p) => p.exitCode === null);
        for (const p of procs) p.kill();
      }, 15_000);
      const codes = await Promise.all(procs.map((p) => p.exited));
      clearTimeout(watchdog);
      const bad = codes.findIndex((c) => c !== 0);
      if (bad !== -1) {
        const stderr = await new Response(procs[bad]!.stderr).text();
        const note = wedged >= 0 ? ` (watchdog killed child ${String(wedged)})` : "";
        throw new Error(`subprocess ${String(bad)} failed on round ${String(i)}${note}\n${stderr}`);
      }
    }

    const cfg = loadConfig(cfgPath);
    const names = cfg.clusters
      .find((c) => c.name === "home")!
      .nodes.map((n) => n.name)
      .sort();
    for (let i = 0; i < rounds; i++) {
      for (let k = 0; k < children; k++) {
        expect(names).toContain(`stale-${String(i)}-${String(k)}`);
      }
    }
  }, 25_000);

  test("stale pidfile (dead holder) is reaped and the new mutator proceeds", () => {
    // Simulate a holder that crashed without releasing: pid 1 is
    // always alive, so pick a pid that's virtually never allocated
    // (very high; `process.kill(N, 0)` returns ESRCH for missing pids).
    const lockPath = `${cfgPath}.lock`;
    writeFileSync(lockPath, "2147483000");
    expect(existsSync(lockPath)).toBe(true);

    mutateConfig(cfgPath, (cfg) =>
      upsertNode(cfg, "home", { name: "reaped", endpoint: "https://x:7" }),
    );

    // After successful mutation the lock is released.
    expect(existsSync(lockPath)).toBe(false);
    const cfg = loadConfig(cfgPath);
    expect(cfg.clusters[0]!.nodes.some((n) => n.name === "reaped")).toBe(true);
  });

  test("throws with a clear error when the lock is held by a live process beyond the retry window", async () => {
    // Spawn a child that grabs the lock and then sleeps well past the
    // parent's ~2s acquire deadline. The parent's
    // mutateConfig must throw rather than lose or clobber a write.
    const holderScript = `
      import { openSync, writeSync } from "node:fs";
      const fd = openSync(process.env.LOCK_PATH, "wx");
      writeSync(fd, String(process.pid));
      // Keep the fd open — hold the lock until parent kills us.
      setInterval(() => {}, 1000);
    `;
    const scriptPath = join(tmp, "holder.mjs");
    writeFileSync(scriptPath, holderScript);
    const lockPath = `${cfgPath}.lock`;
    const holder = Bun.spawn({
      cmd: ["bun", "run", scriptPath],
      env: { ...process.env, LOCK_PATH: lockPath },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // A just-created lock may still be empty while the holder is scheduled out.
      const holderPid = String(holder.pid);
      const lockOwner = (): string => (existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && lockOwner() !== holderPid) {
        await Bun.sleep(20);
      }
      expect(lockOwner()).toBe(holderPid);

      const start = Date.now();
      expect(() =>
        mutateConfig(cfgPath, (cfg) =>
          upsertNode(cfg, "home", { name: "shouldnotpersist", endpoint: "https://x:8" }),
        ),
      ).toThrow(/still held after \d+ms/);
      const elapsed = Date.now() - start;
      // Bounded wait: the acquire loop stops at a 2s deadline plus at most one
      // attempt, so 4s leaves a wide margin on slow runners. The deadline itself
      // is pinned on a fake clock in kubeconfig-lock-deadline.test.ts.
      expect(elapsed).toBeGreaterThanOrEqual(1_500);
      expect(elapsed).toBeLessThan(4_000);

      // And the mutation must NOT have leaked into the config.
      const cfg = loadConfig(cfgPath);
      expect(cfg.clusters[0]!.nodes.some((n) => n.name === "shouldnotpersist")).toBe(false);
    } finally {
      holder.kill();
      await holder.exited;
    }
  }, 15_000);
});

describe("saveConfig — atomic write (no torn reads)", () => {
  test("a subprocess hammering readFileSync during many saves never observes a torn/empty file", async () => {
    // Bulk up the config so serialization spans a measurable window —
    // the OS-level O_TRUNC step of a bare writeFileSync opens a torn-
    // read window a concurrent process can slip into. Same-process
    // readers can't catch this (sync JS runs to completion), so the
    // reader lives in a Bun subprocess that spins on readFileSync.
    let cfg: Config = freshConfig();
    for (let i = 0; i < 400; i++) {
      cfg = upsertNode(cfg, "home", {
        name: `bulk-${String(i)}`,
        endpoint: `https://bulk-${String(i)}.example.lan:7843`,
      });
    }
    saveConfig(cfg, cfgPath);

    // The child script lives in os tmpdir, outside any package root — a
    // bare "yaml" specifier there resolves to nothing and bun auto-installs
    // latest into ~/.bun/install/cache, which lands inside the repo when
    // HOME is sandboxed to the worktree (eslint then lints the cache and
    // fails). Import by resolved absolute path instead.
    const readerScript = `
      import { readFileSync, existsSync } from "node:fs";
      import { parse } from "${resolveYamlModule()}";
      const path = process.env.CFG_PATH;
      const errors = [];
      const start = Date.now();
      while (Date.now() - start < 3000) {
        try {
          if (!existsSync(path)) continue;
          const raw = readFileSync(path, "utf8");
          if (raw.length === 0) { errors.push("empty"); continue; }
          const parsed = parse(raw);
          if (parsed?.apiVersion !== "llamactl/v1" || parsed?.kind !== "Config") {
            errors.push("bad_shape");
          }
        } catch (err) {
          errors.push("parse:" + err.message.slice(0, 60));
        }
      }
      process.stdout.write(JSON.stringify(errors));
    `;
    const readerPath = join(tmp, "reader.mjs");
    writeFileSync(readerPath, readerScript);
    const reader = Bun.spawn({
      cmd: ["bun", "run", readerPath],
      env: { ...process.env, CFG_PATH: cfgPath },
      stdout: "pipe",
      stderr: "pipe",
    });

    // Writer: rapid saves for the reader's full window. Under the
    // pre-fix bare-writeFileSync path the reader trips repeatedly on
    // the O_TRUNC window and reports "empty" reads.
    const writerDeadline = Date.now() + 2_500;
    let iter = 0;
    while (Date.now() < writerDeadline) {
      cfg = upsertNode(cfg, "home", {
        name: `writer-${String(iter++)}`,
        endpoint: `https://writer-${String(iter)}.lan:7843`,
      });
      saveConfig(cfg, cfgPath);
      // Yield briefly so the reader subprocess gets scheduled between
      // saves; without this the sync writeFileSync hogs the CPU and
      // the reader never lands during the torn window.
      await new Promise((r) => setTimeout(r, 1));
    }

    await reader.exited;
    const raw = await new Response(reader.stdout).text();
    const errors = JSON.parse(raw || "[]") as string[];
    // We tolerate ENOENT-flavoured errors from the file-doesn't-exist
    // sliver (the tempdir may briefly not have it); the pin is on
    // torn-content reads specifically.
    const contentErrors = errors.filter(
      (e) => e === "empty" || e === "bad_shape" || e.startsWith("parse:"),
    );
    expect(contentErrors).toEqual([]);
  }, 15_000);
});

function resolveKubeconfigModule(): string {
  return new URL("../../src/config/kubeconfig.ts", import.meta.url).pathname;
}

function resolveYamlModule(): string {
  return createRequire(import.meta.url).resolve("yaml");
}

import { expect, test } from "bun:test";
import { join } from "node:path";

import { readdirSync, readFileSync } from "../src/safe-fs.js";
import { createDecodeGuard } from "../src/sandbox/decode-guard.js";
import { createDecodeProbe, createSliceThrottle } from "../src/sandbox/guard-signals.js";

const dir = join(import.meta.dir, "../src/sandbox");
const files = readdirSync(dir).filter((f) => f === "decode-guard.ts" || /^guard-.*\.ts$/.test(f));
const forbidden = [
  /gufo/i,
  /podman/i,
  /(^|[^A-Za-z0-9_])pid[a-z]*([^A-Za-z0-9_]|$)|Pid|PID/,
  /process\.kill/,
  /systemd-run/,
  /modelhost/i,
  /80(?:)80/,
  /\.service\b/,
  /\bimport\s*\(/,
  /\brequire\s*\(/,
  /spawnSync|Bun\.\$/,
  /['`]systemctl/,
];
const allowed =
  /^(\.\/(decode-guard|guard-[a-z-]+|host-facts|service)\.js|\.\.\/workload\/(inference-observations|bounded-json)\.js|@llamactl\/fleet-supervisor|@llamactl\/core\/config\/agent-sandbox-config|@cell\/node)$/;
// Kills: spawner-verb
test("command literals following the executable are allowlisted", () => {
  const source = readFileSync(join(dir, "guard-signals.ts"), "utf8");
  const command = /"systemctl"([\s\S]*?)GUARD_SLICE/.exec(source)?.[1];
  expect(command).toBeDefined();
  expect(Array.from((command ?? "").matchAll(/"([^"]+)"/g), (match) => match[1])).toEqual([
    "--user",
    "set-property",
    "--runtime",
  ]);
});
test("scan includes all guard files", () => {
  expect(files).toContain("decode-guard.ts");
  expect(files).toContain("guard-signals.ts");
  expect(files).toContain("guard-leases.ts");
});
test("forbidden patterns detect synthetic examples", () => {
  for (const example of [
    ["gufo-z13-modelhost-", "80", "80"].join(""),
    "llama-server.service",
    "process.kill(pid)",
    "MainPID",
    "readPidFile",
    "pidof",
    "systemd-run --user",
    "podman inspect",
    'import("../workload/apply.js")',
  ])
    expect(forbidden.some((pattern) => pattern.test(example))).toBe(true);
});
test("source and imports obey isolation boundary", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  let commandCount = 0;
  let spawnCount = 0;
  for (const file of files) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const pattern of forbidden) expect(source).not.toMatch(pattern);
    expect(source).not.toMatch(
      /"(?:start|stop|restart|kill|freeze|thaw|enable|disable|mask|daemon-reload|reset-failed)"/,
    );
    const imports = [
      ...transpiler.scanImports(source).map((item) => item.path),
      ...Array.from(source.matchAll(/(?:from|import)\s+"([^"]+)"/g), (match) => match[1] ?? ""),
    ];
    for (const specifier of imports) expect(specifier).toMatch(allowed);
    commandCount += (source.match(/"systemctl"/g) ?? []).length;
    const count = (source.match(/Bun\.spawn/g) ?? []).length;
    if (file !== "guard-signals.ts") expect(count).toBe(0);
    spawnCount += count;
  }
  expect(commandCount).toBe(1);
  expect(spawnCount).toBe(1);
  const node = readFileSync(join(dir, "node.ts"), "utf8");
  expect(node).not.toMatch(/systemctl|set-property|gufo/i);
});
test("guard uses only the slice command and configured probe", async () => {
  const commands: string[][] = [];
  const urls: string[] = [];
  let now = 0;
  let value = 100;
  let preemptions = 0;
  let leases: { leaseId: string; client: string; preemptible: boolean }[] = [];
  const quota = createSliceThrottle((argv) => {
    commands.push([...argv]);
    return Promise.resolve({ code: 0 });
  });
  const fetcher: NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]> = (url) => {
    urls.push(url.toString());
    return Promise.resolve(Response.json({ timings: { predicted_per_second: 100 } }));
  };
  const probe = createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher });
  const guard = createDecodeGuard({
    thresholds: { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 },
    cpuQuotaPct: 400,
    throttleEnabled: true,
    observe: () =>
      Promise.resolve({ samples: [{ source: "work", decodeTps: value }], traffic: false }),
    probe,
    setQuota: quota,
    nowMs: () => now,
    schedule: () => (): void => {
      return;
    },
  });
  guard.start({
    wake: () => {
      return;
    },
    leases: {
      active: () => Promise.resolve(leases),
      preempt: () => {
        preemptions++;
        return Promise.resolve();
      },
    },
  });
  for (let i = 0; i < 3; i++) await guard.tick();
  leases = [{ leaseId: "a", client: "c", preemptible: true }];
  now = 61000;
  value = 90;
  await guard.tick();
  expect(guard.band()).toBe("throttled");
  now = 122000;
  value = 80;
  await guard.tick();
  expect(guard.band()).toBe("closed");
  now = 242000;
  await guard.tick();
  expect(preemptions).toBe(1);
  now = 303000;
  value = 100;
  await guard.tick();
  expect(guard.band()).toBe("open");
  await guard.stop();
  expect(commands.length).toBeGreaterThan(1);
  for (const argv of commands)
    expect([
      ["systemctl", "--user", "set-property", "--runtime", "llsbx.slice", "CPUQuota=200%"],
      ["systemctl", "--user", "set-property", "--runtime", "llsbx.slice", "CPUQuota=400%"],
    ]).toContainEqual(argv);
  expect(urls.length).toBeGreaterThan(0);
  for (const url of urls) expect(url).toBe("http://127.0.0.1:19001/v1/chat/completions");
});

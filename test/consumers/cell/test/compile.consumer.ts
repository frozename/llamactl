import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "llamactl-cell-compile-"));
const probe = join(dir, "probe");

async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

beforeAll(async () => {
  const result = await run([
    process.execPath,
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    resolve(import.meta.dir, "../src/compile-probe.ts"),
    "--outfile",
    probe,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
}, 120_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("compiled host exposes the cell functions", async () => {
  const result = await run([probe, "a", "b"]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    createNodeService: "function",
    runClient: "function",
    createExchangeConnect: "function",
  });
});

test("compiled helper rejects an unknown kind", async () => {
  const result = await run([probe, "__cell-helper", "1", "bogus"]);
  expect(result.exitCode, result.stderr).toBe(2);
  expect(result.stderr).toContain("unknown cell helper kind");
});

test("compiled helper rejects a protocol mismatch", async () => {
  const result = await run([probe, "__cell-helper", "9", "workspace"]);
  expect(result.exitCode, result.stderr).toBe(23);
  expect(result.stderr).toContain("cell helper protocol mismatch");
});

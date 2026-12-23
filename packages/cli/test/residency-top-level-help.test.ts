// #284 (DF-11): top-level help must project every dispatched residency verb
// without stealing continuation rows from a neighbouring verb.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const SPAWN_TIMEOUT_MS = 15_000;
const CLI_SPAWN_TEST_TIMEOUT_MS = 30_000;

let tmp = "";
let topHelp = "";
let residencyUsage = "";
let rows = new Map<string, string>();
let blocks = new Map<string, string>();

function runBin(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [join(import.meta.dir, "../src/bin.ts"), ...args], {
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      HOME: tmp,
      DEV_STORAGE: tmp,
      LLAMACTL_RESIDENCY_STORE: join(tmp, "rs.sqlite"),
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function subcommandRows(usage: string): Map<string, string> {
  const lines = usage.split("\n");
  const start = lines.indexOf("Subcommands:");
  const end = lines.indexOf("Example:");
  const out = new Map<string, string>();
  if (start === -1 || end === -1 || end <= start) return out;
  for (const line of lines.slice(start + 1, end)) {
    const match = /^ {2}([a-z][a-z-]*) /.exec(line);
    const verb = match?.[1];
    if (verb !== undefined) out.set(verb, line);
  }
  return out;
}

function residencyBlocks(help: string): Map<string, string> {
  const lines = help.split("\n");
  const out = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const match = /^ {2}llamactl residency ([a-z][a-z-]*)\b/.exec(line);
    const verb = match?.[1];
    if (verb === undefined) continue;
    const block = [line];
    let end = i + 1;
    while (end < lines.length) {
      const continuation = lines[end];
      if (continuation === undefined || !/^ {6,}\S/.test(continuation)) break;
      block.push(continuation);
      end += 1;
    }
    out.set(verb, block.join("\n"));
    i = end - 1;
  }
  return out;
}

function flagsOf(text: string): Set<string> {
  return new Set(text.match(/--[a-z][a-z-]*/g) ?? []);
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-res-tophelp-"));

  const top = runBin(["--help"]);
  expect(top.status).toBe(0);
  topHelp = top.stdout;

  const residency = runBin(["residency", "--help"]);
  expect(residency.status).toBe(0);
  residencyUsage = residency.stdout;

  rows = subcommandRows(residencyUsage);
  blocks = residencyBlocks(topHelp);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("top-level residency help projection", () => {
  test(
    "G0 residency usage and top-level help fixtures are non-vacuous",
    () => {
      for (const verb of [
        "status",
        "plan",
        "profiles",
        "apply-profile",
        "load",
        "unload",
        "cancel-operation",
        "force-unload",
        "resolve-inference-hold",
        "evict-idle",
        "release-idle",
        "release-session",
      ]) {
        expect(rows.has(verb)).toBe(true);
      }
      expect(blocks.size).toBeGreaterThan(0);
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "R1 top-level residency plan help owns its --to continuation line",
    () => {
      const lines = topHelp.split("\n");
      const planIndex = lines.findIndex((line) =>
        line.startsWith("  llamactl residency plan --node <name>"),
      );
      expect(planIndex).toBeGreaterThanOrEqual(0);
      const next = planIndex === -1 ? undefined : lines[planIndex + 1];
      expect(next ?? "").toMatch(/^ {6,}--to <profile> \[--from <profile>\]/);
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "R2 every dispatched residency subcommand has a top-level help block",
    () => {
      const missing = [...rows.keys()].filter((verb) => !blocks.has(verb)).sort();
      expect(missing).toEqual([]);
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "R3 top-level residency blocks do not take another verb's flags",
    () => {
      const mismatches: string[] = [];
      for (const [verb, block] of blocks) {
        const rowFlags = flagsOf(rows.get(verb) ?? "");
        for (const flag of flagsOf(block)) {
          if (flag === "--node" || flag === "--help") continue;
          if (!rowFlags.has(flag)) mismatches.push(`${verb}:${flag}`);
        }
      }
      expect(mismatches.sort()).toEqual([]);
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );

  test(
    "R4 load and unload top-level help blocks include their execution flags",
    () => {
      const load = blocks.get("load") ?? "";
      const unload = blocks.get("unload") ?? "";
      expect(unload).toContain("--wait-seconds");
      expect(load).toContain("--execute --yes");
      expect(unload).toContain("--execute --yes");
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );
});

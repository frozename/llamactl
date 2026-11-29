// Part of frozename/llamactl#518: candidate test compare table flags experimental and degraded rels
import type { bench, candidateTest } from "@llamactl/core";

import { afterEach, describe, expect, test } from "bun:test";

import * as candidateCmd from "../src/commands/candidate.js";
import { makeTempRuntime, runCli } from "./helpers.js";

function format(rows: readonly bench.BenchCompareRow[]): string {
  const fn = (candidateCmd as unknown as Record<string, unknown>)["formatCandidateCompareTable"];
  expect(typeof fn).toBe("function");
  return (fn as (r: readonly bench.BenchCompareRow[]) => string)(rows);
}

function summary(result: candidateTest.CandidateTestResult): string {
  const fn = (candidateCmd as unknown as Record<string, unknown>)["formatCandidateSummary"];
  expect(typeof fn).toBe("function");
  return (fn as (r: candidateTest.CandidateTestResult) => string)(result);
}

function row(overrides: Partial<bench.BenchCompareRow> = {}): bench.BenchCompareRow {
  const defaults: bench.BenchCompareRow = {
    label: "Demo Q4",
    class: "general",
    scope: "candidate",
    rel: "Demo-GGUF/Demo-Q4_K_M.gguf",
    installed: true,
    mode: "text",
    ctx: "32768",
    build: "b1",
    machine: "macbook-pro-48g",
    tuned: {
      profile: "default",
      gen_tps: "11.13",
      prompt_tps: "103.18",
      updated_at: "2026-11-28T00:00:00Z",
      legacy: false,
    },
    vision: null,
  };
  return { ...defaults, ...overrides };
}

function compareLine(label: string): string {
  return `${label.padEnd(24)} class=${"general".padEnd(11)} gen=${"11.13".padEnd(10)} prompt=${"103.18".padEnd(10)} tuned=${"default".padEnd(12)} mode=${"text".padEnd(6)} ctx=${"32768".padEnd(6)} model=Demo-GGUF/Demo-Q4_K_M.gguf\n`;
}

const temps: ReturnType<typeof makeTempRuntime>[] = [];

afterEach(() => {
  for (const temp of temps.splice(0)) temp.cleanup();
});

describe("candidate test compare table qualification (#518)", () => {
  test("C1: an experimental tuned row carries the qualification suffix", () => {
    expect(format([row({ qualificationStage: "experimental" })])).toBe(
      `${"Demo Q4".padEnd(24)} class=${"general".padEnd(11)} gen=${"11.13".padEnd(10)} prompt=${"103.18".padEnd(10)} tuned=${"default".padEnd(12)} mode=${"text".padEnd(6)} ctx=${"32768".padEnd(6)} model=Demo-GGUF/Demo-Q4_K_M.gguf qualification=experimental\n`,
    );
  });

  test("C2: a degraded tuned row carries the qualification suffix", () => {
    expect(format([row({ qualificationStage: "degraded" })])).toEndWith(
      "model=Demo-GGUF/Demo-Q4_K_M.gguf qualification=degraded\n",
    );
  });

  test("C3: validated, candidate, production, and unstaged rows carry no suffix", () => {
    const output = format([
      row({ qualificationStage: "validated" }),
      row({ qualificationStage: "candidate" }),
      row({ qualificationStage: "production" }),
      row(),
    ]);
    expect(output).toBe(compareLine("Demo Q4").repeat(4));
    expect(output).not.toContain("qualification=");
  });

  test("C4: mixed rows keep input order and only experimental or degraded rows carry the suffix", () => {
    const output = format([
      row({ label: "A", qualificationStage: "experimental" }),
      row({ label: "B", qualificationStage: "production" }),
      row({ label: "C", qualificationStage: "degraded" }),
    ]);
    expect(output).toBe(
      `${compareLine("A").replace(/\n$/, " qualification=experimental\n")}${compareLine("B")}${compareLine("C").replace(/\n$/, " qualification=degraded\n")}`,
    );
  });

  test("C5: a vision detail line does not repeat the qualification suffix", () => {
    const output = format([
      row({
        qualificationStage: "experimental",
        vision: {
          load_ms: "100",
          image_encode_ms: "20",
          prompt_tps: "50",
          gen_tps: "8",
          updated_at: "2026-11-28T00:00:00Z",
        },
      }),
    ]);
    const lines = output.split("\n");
    expect(lines).toHaveLength(3);
    const first = lines[0];
    const second = lines[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) throw new Error("missing compare lines");
    expect(first).toEndWith(" qualification=experimental");
    expect(second).toStartWith(`${" ".repeat(24)} vision=`);
    expect(second).not.toContain("qualification=");
    expect(lines[2]).toBe("");
  });

  test("C6: untuned rows are omitted and an all-untuned list is empty", () => {
    expect(format([row({ tuned: null }), row()])).toBe(compareLine("Demo Q4"));
    expect(format([row({ tuned: null })])).toBe("");
  });

  test("C8: the printed summary ends with the compare table carrying the suffix", () => {
    const result: candidateTest.CandidateTestResult = {
      repo: "Demo-GGUF",
      file: "Demo-Q4_K_M.gguf",
      rel: "Demo-GGUF/Demo-Q4_K_M.gguf",
      machine: "macbook-pro-48g",
      mode: "text",
      ctx: "32768",
      build: "b1",
      curatedAdded: false,
      pull: {
        repo: "Demo-GGUF",
        file: "Demo-Q4_K_M.gguf",
        rel: "Demo-GGUF/Demo-Q4_K_M.gguf",
        target: "/tmp/models/Demo-GGUF",
        wasMissing: false,
        requestedFiles: ["Demo-Q4_K_M.gguf"],
        mmproj: null,
        code: 0,
      },
      preset: { ran: false, reason: "already tuned" },
      vision: { ran: false, reason: "text model" },
      compare: [row({ qualificationStage: "experimental" })],
    };
    const output = summary(result);
    expect(output).toBe(
      [
        "rel=Demo-GGUF/Demo-Q4_K_M.gguf",
        "machine=macbook-pro-48g mode=text ctx=32768 build=b1",
        "curated_added=no",
        "pull_code=0 wasMissing=false",
        "preset skipped: already tuned",
        "vision skipped: text model",
        "",
        "compare:",
        compareLine("Demo Q4").replace(/\n$/, " qualification=experimental\n"),
      ].join("\n"),
    );
    expect(output).toMatch(/\ncompare:\n[^\n]* qualification=experimental\n$/);
  });

  test("C7: candidate help documents experimental and degraded qualification suffixes", () => {
    const temp = makeTempRuntime();
    temps.push(temp);
    const r = runCli(["candidate", "--help"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("qualification=experimental");
    expect(r.stdout).toContain("qualification=degraded");
  });
});

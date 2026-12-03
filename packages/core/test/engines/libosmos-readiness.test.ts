// Part of #557: pins the libosmos validateSpec readiness contract. The
// adapter owns a /health 200 status-ok probe; a declared readiness may only
// tighten that contract, never replace it with an earlier or weaker signal.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ModelHostReadiness, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const adapter = ENGINES.libosmos;

const dir = mkdtempSync(join(tmpdir(), "libosmos-readiness-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

const expectReadinessRefusal = (readiness: ModelHostReadiness): void => {
  expect(adapter.validateSpec({ ...spec, readiness })).toEqual({
    ok: false,
    error: expect.stringContaining("readiness") as string,
  });
};

const expectReadinessAcceptance = (readiness: ModelHostReadiness): void => {
  expect(adapter.validateSpec({ ...spec, readiness })).toEqual({ ok: true });
};

describe("libosmos validateSpec readiness", () => {
  test("refuses readiness on /v1/models because it answers before load", () => {
    expectReadinessRefusal({ path: "/v1/models", expectStatus: 200 });
  });

  test("refuses a declared readiness that drops the built-in status-ok condition", () => {
    expectReadinessRefusal({ path: "/health", expectStatus: 200 });
  });

  test("refuses readiness that accepts status loading", () => {
    expectReadinessRefusal({
      path: "/health",
      expectStatus: 200,
      expectJson: { status: "loading" },
    });
  });

  test("refuses readiness that accepts a non-200 health status", () => {
    expectReadinessRefusal({
      path: "/health",
      expectStatus: 204,
      expectJson: { status: "ok" },
    });
  });

  test("refuses readiness whose health path carries a query string", () => {
    expectReadinessRefusal({
      path: "/health?verbose=1",
      expectStatus: 200,
      expectJson: { status: "ok" },
    });
  });

  test("refuses readiness on /healthz", () => {
    expectReadinessRefusal({ path: "/healthz", expectJson: { status: "ok" } });
  });

  test("accepts a spec with readiness absent", () => {
    expect(adapter.validateSpec(spec)).toEqual({ ok: true });
  });

  test("accepts the built-in health readiness contract", () => {
    expectReadinessAcceptance({
      path: "/health",
      expectStatus: 200,
      expectJson: { status: "ok" },
    });
  });

  test("treats an omitted expectStatus as 200", () => {
    expectReadinessAcceptance({ path: "/health", expectJson: { status: "ok" } });
  });

  test("accepts extra expectJson keys because they only add conditions", () => {
    expectReadinessAcceptance({
      path: "/health",
      expectStatus: 200,
      expectJson: { status: "ok", model: "x" },
    });
  });

  test("reports extraArgs errors before readiness errors", () => {
    const result = adapter.validateSpec({
      ...spec,
      extraArgs: ["--max-context", "65536", "--overlay", "x"],
      readiness: { path: "/v1/models" },
    });
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("not an osmos-api setting: --overlay") as string,
    });
    if (result.ok) throw new Error("expected validation failure");
    expect(result.error).not.toContain("readiness");
  });
});

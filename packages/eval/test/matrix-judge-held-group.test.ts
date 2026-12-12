import { catalog } from "@llamactl/core";
import {
  RESIDENCY_GROUPS,
  type ResidencyGroupDeclaration,
} from "@llamactl/core/residency/lifecycle";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import {
  launchGateRefusal,
  listCellRows,
  type ModelSpec,
  runMatrix,
  type WorkloadEval,
} from "../src/index.js";
import { matrixExclusiveGroup } from "../src/matrix/launch-gate.js";
import { __ownedProcsForTests } from "../src/matrix/lifecycle.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";

const GROUP = "z13-large-gpu";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const STORE_REFUSAL =
  "residency lifecycle refused GLM-x downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready";
const GATE_ENV_KEYS = [
  "LLAMA_CPP_MODELS",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-judge-held-"));
  dirs.push(dir);
  return dir;
}

function baseModel(overrides: Partial<ModelSpec>): ModelSpec {
  return {
    name: "test",
    gguf_path: "/tmp/none.gguf",
    quant: "Q4",
    family: "test",
    size_params: "1b",
    host: "127.0.0.1",
    port: 65501,
    extra_args: [],
    ...overrides,
  };
}

async function freePort(): Promise<number> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = server.port!;
  await server.stop(true);
  return port;
}

async function fakeManagedModel(name: string): Promise<{ model: ModelSpec; marker: string }> {
  const dir = tempDir();
  const marker = join(dir, "engine-spawned.marker");
  const script = join(dir, "fake-server.sh");
  writeFileSync(script, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(script, 0o755);
  const port = await freePort();
  return {
    marker,
    model: baseModel({ name, managed: true, binary: script, port }),
  };
}

async function ownedFakeModel(name: string): Promise<ModelSpec> {
  const dir = tempDir();
  const serve = join(dir, "serve.mjs");
  writeFileSync(
    serve,
    [
      'const portIndex = process.argv.indexOf("--port");',
      'const port = Number.parseInt(process.argv[portIndex + 1] ?? "", 10);',
      "Bun.serve({",
      '  hostname: "127.0.0.1",',
      "  port,",
      "  fetch(req) {",
      "    const path = new URL(req.url).pathname;",
      '    if (req.method === "GET" && path === "/health") {',
      '      return new Response("ok");',
      "    }",
      '    if (req.method === "POST" && path === "/v1/chat/completions") {',
      "      return Response.json({",
      '        choices: [{ message: { content: "yes" } }],',
      "        usage: { completion_tokens: 1 },",
      "      });",
      "    }",
      '    return new Response("not found", { status: 404 });',
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  const script = join(dir, "serve.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serve)} "$@"\n`,
  );
  chmodSync(script, 0o755);
  const port = await freePort();
  return baseModel({ name, managed: true, binary: script, port });
}

function startHealthServer(): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req): Response {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/health") {
        return new Response("ok");
      }
      if (req.method === "POST" && path === "/v1/chat/completions") {
        return Response.json({
          choices: [{ message: { content: "yes" } }],
          usage: { completion_tokens: 1 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return server;
}

function minimalWorkload(name: string, dir: string, judgeModel?: ModelSpec): WorkloadEval {
  const corpusPath = join(dir, "corpus.jsonl");
  writeFileSync(corpusPath, `${JSON.stringify({ prompt: "q", label: "yes" })}\n`);
  return {
    name,
    corpus_path: corpusPath,
    prompt_builder: () => ({ messages: [{ role: "user", content: "q" }] }),
    scorer: () => ({ metrics: { exact_match: 1 }, prediction: "yes", gold: "yes" }),
    ...(judgeModel !== undefined ? { judge_model: judgeModel } : {}),
  };
}

function heldJudgeRefusal(judge: ModelSpec, model: ModelSpec): string {
  return `residency lifecycle refused ${judge.name} downloaded -> loading: ExclusiveGroupOccupied: exclusive group ${GROUP} is held by ${model.name} (booted by this eval matrix run)`;
}

async function captureWarnings(run: (warnings: string[]) => Promise<void>): Promise<void> {
  const warnings: string[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
  try {
    await run(warnings);
  } finally {
    warnSpy.mockRestore();
  }
}

function expectJudgeBootErrorCell(
  db: Database,
  runId: string,
  judge: ModelSpec,
  expectedRefusal: string,
): void {
  const rows = listCellRows(db, { run_id: runId });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.errors).toBe(1);
  const perClass = JSON.parse(rows[0]?.per_class_metrics_json ?? "{}") as Record<string, unknown>;
  expect(perClass["error"]).toBe(
    `judge ${judge.name} boot failed: eval matrix: ${expectedRefusal}`,
  );
}

function withGateEnv(dir: string, modelsDir: string): () => void {
  const customCatalog = join(dir, "curated-models.tsv");
  if (!existsSync(customCatalog)) {
    writeFileSync(customCatalog, "");
  }
  const savedEnv = new Map<string, string | undefined>();
  for (const key of GATE_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env["LLAMA_CPP_MODELS"] = modelsDir;
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(dir, "missing", "operations.sqlite");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = customCatalog;
  return () => {
    for (const key of GATE_ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  };
}

function writeEmptyFile(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

function customRow(rel: string, id: string, residencyGroup: string): string {
  return catalog.formatCatalogRow({
    id,
    label: id,
    family: "custom",
    class: "custom",
    scope: "test",
    rel,
    repo: `test/${id}`,
    format: "gguf",
    residencyGroup,
  });
}

describe("matrix judge boot held by the run-owned model (#517)", () => {
  test("H1 a same-group judge is refused before spawn when the matrix owns the model", async () => {
    const model = await ownedFakeModel("h1-model");
    const judge = await fakeManagedModel("h1-judge");
    const dir = tempDir();
    const workload = minimalWorkload("h1-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((): string | null => null);
    try {
      await captureWarnings(async (warnings) => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          exclusiveGroupOf: (): string | null => GROUP,
          launchRefusal,
        };
        const result = await runMatrix(opts);
        const expected = heldJudgeRefusal(judge.model, model);

        expect(warnings.join("\n")).toContain(
          `[matrix] failed to boot judge for h1-wl: eval matrix: ${expected}`,
        );
        expect(existsSync(judge.marker)).toBe(false);
        expectJudgeBootErrorCell(db, result.runId, judge.model, expected);
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("H2 the held group is the group of the model under test, per model", async () => {
    const otherModel = await ownedFakeModel("h2-other-model");
    const model = await ownedFakeModel("h2-model");
    const judge = await fakeManagedModel("h2-judge");
    const dir = tempDir();
    const workload = minimalWorkload("h2-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((): string | null => null);
    const resolverCalls: string[] = [];
    try {
      await captureWarnings(async (warnings) => {
        const opts = {
          models: [otherModel, model],
          workloads: [workload],
          db,
          // The judge and the second model declare GROUP; the first model declares
          // a different exclusive group, so a held group taken from the judge, or
          // carried over from another model, refuses the wrong cell.
          exclusiveGroupOf: (candidate: ModelSpec): string | null => {
            resolverCalls.push(candidate.name);
            return candidate.name === otherModel.name ? "other-exclusive-group" : GROUP;
          },
          launchRefusal,
        };
        await runMatrix(opts);
        const text = warnings.join("\n");

        expect(text).not.toContain(`is held by ${otherModel.name}`);
        expect(text).not.toContain("exclusive group other-exclusive-group");
        expect(text).toContain(
          `[matrix] failed to boot judge for h2-wl: eval matrix: ${heldJudgeRefusal(judge.model, model)}`,
        );
        // The first model's judge cell reached the store gate and spawned.
        expect(launchRefusal).toHaveBeenCalledWith(judge.model, expect.any(Object));
        expect(existsSync(judge.marker)).toBe(true);
        expect(resolverCalls).toContain(otherModel.name);
        expect(resolverCalls).toContain(model.name);
      });
    } finally {
      db.close();
    }
  }, 60_000);

  test("H3 a throwing resolver still tears down the engine this run booted", async () => {
    const model = await ownedFakeModel("h3-model");
    const judge = await fakeManagedModel("h3-judge");
    const dir = tempDir();
    const workload = minimalWorkload("h3-wl", dir, judge.model);
    const db = new Database(":memory:");
    const ownedBefore = new Set(__ownedProcsForTests());
    try {
      await captureWarnings(async () => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          exclusiveGroupOf: (): string | null => {
            throw new Error("h3 resolver failure");
          },
          launchRefusal: (): string | null => null,
        };
        let thrown: unknown;
        try {
          await runMatrix(opts);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe("h3 resolver failure");

        const leaked = [...__ownedProcsForTests()].filter((proc) => !ownedBefore.has(proc));
        for (const proc of leaked) {
          proc.kill("SIGKILL");
        }
        expect(leaked).toHaveLength(0);
        const health = await fetch(`http://127.0.0.1:${String(model.port)}/health`).then(
          (res) => res.status,
          () => null,
        );
        expect(health).toBeNull();
        expect(existsSync(judge.marker)).toBe(false);
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("G1 a judge outside the model's group still reaches the store gate and spawns", async () => {
    const model = await ownedFakeModel("g1-model");
    const judge = await fakeManagedModel("g1-judge");
    const dir = tempDir();
    const workload = minimalWorkload("g1-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((): string | null => null);
    try {
      await captureWarnings(async (warnings) => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          exclusiveGroupOf: (candidate: ModelSpec): string | null =>
            candidate.name === model.name ? GROUP : null,
          launchRefusal,
        };
        await runMatrix(opts);

        expect(existsSync(judge.marker)).toBe(true);
        expect(warnings.join("\n")).not.toContain("held by");
        expect(launchRefusal).toHaveBeenCalledWith(judge.model, expect.any(Object));
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("G2 an adopted model engine does not hold the group for the judge", async () => {
    const server = startHealthServer();
    const model = baseModel({
      name: "g2-adopted-model",
      managed: false,
      port: server.port!,
    });
    const judge = await fakeManagedModel("g2-judge");
    const dir = tempDir();
    const workload = minimalWorkload("g2-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((): string | null => null);
    try {
      await captureWarnings(async (warnings) => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          exclusiveGroupOf: (): string | null => GROUP,
          launchRefusal,
        };
        await runMatrix(opts);

        expect(existsSync(judge.marker)).toBe(true);
        expect(warnings.join("\n")).not.toContain("booted by this eval matrix run");
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("G3 without an exclusive-group resolver the judge boot is unchanged", async () => {
    const model = await ownedFakeModel("g3-model");
    const judge = await fakeManagedModel("g3-judge");
    const dir = tempDir();
    const workload = minimalWorkload("g3-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((): string | null => null);
    try {
      await captureWarnings(async () => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          launchRefusal,
        };
        await runMatrix(opts);

        expect(existsSync(judge.marker)).toBe(true);
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("G4 a different-group judge still uses the store launch refusal", async () => {
    const model = await ownedFakeModel("g4-model");
    const judge = await fakeManagedModel("g4-judge");
    const dir = tempDir();
    const workload = minimalWorkload("g4-wl", dir, judge.model);
    const db = new Database(":memory:");
    const launchRefusal = mock((candidate: ModelSpec): string | null =>
      candidate.name === judge.model.name ? STORE_REFUSAL : null,
    );
    try {
      await captureWarnings(async (warnings) => {
        const opts = {
          models: [model],
          workloads: [workload],
          db,
          exclusiveGroupOf: (candidate: ModelSpec): string | null =>
            candidate.name === model.name ? GROUP : "other",
          launchRefusal,
        };
        await runMatrix(opts);

        expect(warnings.join("\n")).toContain(
          `[matrix] failed to boot judge for g4-wl: eval matrix: ${STORE_REFUSAL}`,
        );
        expect(existsSync(judge.marker)).toBe(false);
      });
    } finally {
      db.close();
    }
  }, 30_000);

  test("M1 matrixExclusiveGroup resolves the declared catalog group without the store", async () => {
    const dir = tempDir();
    const modelsDir = join(dir, "models");
    mkdirSync(modelsDir, { recursive: true });
    const storePath = join(dir, "missing", "operations.sqlite");
    const customCatalog = join(dir, "curated-models.tsv");
    writeFileSync(customCatalog, "");
    const savedEnv = new Map<string, string | undefined>();
    for (const key of GATE_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
    }
    process.env["LLAMA_CPP_MODELS"] = modelsDir;
    process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
    process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = customCatalog;
    try {
      const port = await freePort();
      const glmByPath = baseModel({
        name: "unrelated-name",
        gguf_path: join(modelsDir, GLM_REL),
        port,
      });

      expect(matrixExclusiveGroup(glmByPath)).toBe(GROUP);
      expect(launchGateRefusal(glmByPath.name, glmByPath.gguf_path)).toBeNull();

      const outsideGguf = join(dir, "outside", "glm.gguf");
      const canonicalName = `sub/../${GLM_REL}`;
      const canonicalRel = relative(resolve(modelsDir), resolve(join(modelsDir, canonicalName)));
      expect(canonicalRel).toBe(GLM_REL);
      expect(canonicalRel).not.toBe(canonicalName);
      expect(
        matrixExclusiveGroup(
          baseModel({
            name: canonicalName,
            gguf_path: outsideGguf,
            port,
          }),
        ),
      ).toBe(GROUP);

      // The canonical rel itself as `name` misses the canonical-spelling step
      // (it equals its own canonical form) and must hit the raw-name lookup.
      expect(
        matrixExclusiveGroup(
          baseModel({
            name: GLM_REL,
            gguf_path: outsideGguf,
            port,
          }),
        ),
      ).toBe(GROUP);

      expect(
        matrixExclusiveGroup(
          baseModel({
            name: `../escape/${GLM_REL}`,
            gguf_path: outsideGguf,
            port,
          }),
        ),
      ).toBeNull();
      expect(
        matrixExclusiveGroup(
          baseModel({
            name: "unrelated-model",
            gguf_path: join(modelsDir, "unrelated", "model.gguf"),
            port,
          }),
        ),
      ).toBeNull();
    } finally {
      for (const key of GATE_ENV_KEYS) {
        const value = savedEnv.get(key);
        if (value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = value;
        }
      }
    }
  });
  test("M2 matrixExclusiveGroup maps a gguf through a symlinked models root or alias", () => {
    const dir = tempDir();
    const realModels = join(dir, "real-models");
    const realGlm = writeEmptyFile(join(realModels, GLM_REL));
    const linkModels = join(dir, "link-models");
    symlinkSync(realModels, linkModels, "dir");
    const alias = join(dir, "alias");
    symlinkSync(realModels, alias, "dir");

    // Symlinked root: the real gguf path is lexically outside the link root.
    const restoreLinked = withGateEnv(dir, linkModels);
    try {
      expect(relative(resolve(linkModels), resolve(realGlm)).startsWith("..")).toBe(true);
      expect(matrixExclusiveGroup(baseModel({ name: "glm-linked-root", gguf_path: realGlm }))).toBe(
        GROUP,
      );
    } finally {
      restoreLinked();
    }

    // Symlinked gguf spelling: an alias of the real models root.
    const restoreAlias = withGateEnv(dir, realModels);
    try {
      expect(
        matrixExclusiveGroup(
          baseModel({ name: "glm-alias-spelling", gguf_path: join(alias, GLM_REL) }),
        ),
      ).toBe(GROUP);
    } finally {
      restoreAlias();
    }
  });

  test("M3 a catalog group that is undeclared or declared non-exclusive yields null", () => {
    const dir = tempDir();
    const modelsDir = join(dir, "models");
    const sharedRel = "shared-model/shared.gguf";
    const undeclaredRel = "undeclared-model/undeclared.gguf";
    const exclusiveRel = "exclusive-model/exclusive.gguf";
    writeFileSync(
      join(dir, "curated-models.tsv"),
      `${[
        customRow(sharedRel, "m3-shared", "m3-shared-group"),
        customRow(undeclaredRel, "m3-undeclared", "m3-undeclared-group"),
        customRow(exclusiveRel, "m3-exclusive", GROUP),
      ].join("\n")}\n`,
    );
    const declarations = RESIDENCY_GROUPS as ResidencyGroupDeclaration[];
    declarations.push({ name: "m3-shared-group", exclusive: false });
    const restore = withGateEnv(dir, modelsDir);
    try {
      expect(
        matrixExclusiveGroup(baseModel({ name: "m3-a", gguf_path: join(modelsDir, sharedRel) })),
      ).toBeNull();
      expect(
        matrixExclusiveGroup(
          baseModel({ name: "m3-b", gguf_path: join(modelsDir, undeclaredRel) }),
        ),
      ).toBeNull();
      // Control: the same custom catalog does resolve an exclusive group.
      expect(
        matrixExclusiveGroup(baseModel({ name: "m3-c", gguf_path: join(modelsDir, exclusiveRel) })),
      ).toBe(GROUP);
    } finally {
      restore();
      const index = declarations.findIndex((d) => d.name === "m3-shared-group");
      if (index !== -1) {
        declarations.splice(index, 1);
      }
    }
  });
});

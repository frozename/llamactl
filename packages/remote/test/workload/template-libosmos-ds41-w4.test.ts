import { catalog } from "@llamactl/core";
import { ENGINES } from "@llamactl/core/engines";
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { specForEngine } from "../../src/workload/modelhost-schema.js";
import {
  asRecord,
  carriers,
  expectArmGroup,
  fileClaimingName,
  filesClaimingNodePort,
  hostedModelRels,
  loadModelHostTemplate,
  modelRunsTargetingRel,
  RESERVED_PORTS,
} from "./template-arms.js";

/**
 * Pins for frozename/llamactl#557: the #592 W4 winner arm D-O2-T00 (the
 * DeepSeek V4.1-Flash-1017 UD-IQ1_S host on z13, port 8099) against the
 * libosmos adapter contract. The arm is the W4 tune of D-O2 — build
 * libosmos-934b51b932be-zp1 (v0.5.5 @934b51b9 plus the chat-parse patch),
 * drafted_budget_gib 102, max_context 66560 (65536 + 1024 headroom),
 * OSMOS_STATS=1. osmos-api decodes greedily only (it 400s on temperature /
 * top_p), so no sampling flag may reach the manifest, and the adapter owns
 * --config/--host/--port: the template may only carry osmos settings.
 *
 * The readiness case pins the block the template declares today. Whether
 * that block satisfies the readiness gate that #1021 introduces is a
 * follow-up re-run once #1021 lands, not something this file assumes.
 */
const FILE = "libosmos-ds41-d-o2-t00-z13.yaml";
const NAME = "libosmos-ds41-d-o2-t00-z13";
const PORT = 8099;
const RUNTIME_ARM = "D-O2-T00";
const BINARY = "/home/alex/strix-halo-bench/runtimes/libosmos-934b51b932be-zp1/src/bin/osmos-api";
const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
const PICKS = "osmos-evo-1017/3c6b0aeb256c/picks/UD-IQ1_S/osmos-picks.bin";
const DRAFTER = "osmos-evo-1017/3c6b0aeb256c/dspark-iq2xs";
const CATALOG_ROW_ID = "deepseek41-flash-1017-ud-iq1s";
const IQ1S_ARM_FILE = "libosmos-ds41-ud-iq1s-z13.yaml";
const IQ1S_BASELINE_FILE = "llamacpp-deepseek41-flash-iq1s-z13.yaml";

const EXTRA_ARGS = [
  "--picks",
  PICKS,
  "--dspark",
  DRAFTER,
  "--budget",
  "102",
  "--max-context",
  "66560",
  "--parallel",
  "1",
  "--no-guess",
];

// Flags the adapter owns outright, plus sampling flags the greedy-only
// osmos-api build would answer with a 400.
const REFUSED_FLAGS = [
  "--config",
  "--host",
  "--port",
  "--engine",
  "-m",
  "--model",
  "--temperature",
  "--temp",
  "--top-p",
  "--top-k",
  "--min-p",
];

const READINESS = {
  path: "/health",
  expectStatus: 200,
  expectJson: { status: "ok" },
};

const RESOURCES = { expectedMemoryGiB: 112, residentGiB: 112, diskBackedGiB: 115 };

// Lowercase because templateHeader() lowercases the leading comment block.
const HEADER_PINS = [
  "d-o2-t00",
  "w4",
  "934b51b9",
  "934b51b932be",
  "zp1",
  "0001-chat-parse-zero-param-invokes.patch",
  "a7a1d5bf",
  "2688c0c3",
  "3c6b0aeb256c",
  "dspark",
  "osmos_stats",
  "greedy",
  "66560",
  "111.79",
  "iq4_nl",
  "not runnable",
  "engine libosmos",
  "temperature 0, top_p 1, n 1",
  "osmos_config",
];

const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe(FILE, () => {
  test("parses strictly as a ModelHost manifest", () => {
    const { raw, manifest } = loadModelHostTemplate(FILE);
    expect(manifest.apiVersion).toBe("llamactl/v1");
    expect(manifest.kind).toBe("ModelHost");
    const record = asRecord(raw);
    expect(record?.["kind"]).toBe("ModelHost");
  });

  test("is committed disabled via an explicit enabled: false", () => {
    const { raw, manifest } = loadModelHostTemplate(FILE);
    expect(manifest.spec.enabled).toBe(false);
    const spec = asRecord(asRecord(raw)?.["spec"]);
    expect(spec?.["enabled"]).toBe(false);
  });

  test(`is named ${NAME} with the W4 arm labels`, () => {
    const { manifest } = loadModelHostTemplate(FILE);
    expect(manifest.metadata.name).toBe(NAME);
    const labels = manifest.metadata.labels;
    expect(labels?.["family"]).toBe("deepseek41");
    expect(labels?.["profile"]).toBe("experimental");
    expect(labels?.["bench"]).toBe("w4");
    expect(labels?.["llamactl.io/qualification"]).toBe("experimental");
    expect(labels?.["llamactl.io/residency-group"]).toBe("z13-large-gpu");
    expect(labels?.["llamactl.io/runtime-arm"]).toBe(RUNTIME_ARM);
    expect(labels?.["llamactl.io/backend"]).toBe("hip");
  });

  test("probes readiness via the osmos-api /health endpoint", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    expect(manifest.spec.readiness).toEqual(READINESS);
    expect(specForEngine(manifest.spec).readiness).toEqual(READINESS);
  });

  test("pins the z13 zp1 libosmos identity, endpoint, env and timeout", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    const spec = manifest.spec;
    expect(spec.node).toBe("z13");
    expect(spec.engine).toBe("libosmos");
    expect(spec.restartPolicy).toBe("Never");
    expect(spec.endpoint).toEqual({ host: "127.0.0.1", port: PORT });
    expect(spec.binary).toBe(BINARY);
    expect(isAbsolute(spec.binary)).toBe(true);
    expect(basename(spec.binary)).toBe("osmos-api");
    expect(spec.binaryNames).toBeUndefined();
    expect(spec.env).toEqual({ OSMOS_STATS: "1" });
    expect(spec.timeoutSeconds).toBe(600);
  });

  test("hosts exactly the pinned rel with the W4 osmos extraArgs", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    const hosted = manifest.spec.hostedModels;
    expect(hosted).toHaveLength(1);
    const entry = hosted[0];
    expect(entry?.rel).toBe(REL);
    expect(entry?.lora_path).toBeUndefined();
    expect(entry?.dflash).toBeUndefined();
    const args = manifest.spec.extraArgs;
    expect(args).toStrictEqual(EXTRA_ARGS);
    for (const flag of REFUSED_FLAGS) {
      expect(args).not.toContain(flag);
    }
    const row = catalog.BUILTIN_CATALOG.find((model) => model.id === CATALOG_ROW_ID);
    expect(row).toBeDefined();
    expect(row?.rel).toBe(REL);
    expect(row?.runtime?.engines).toEqual(["llamacpp", "libosmos"]);
  });

  test("builds the osmos-api boot argv under the workload runtime dir", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    const rt = mkTmpDir("llamactl-libosmos-w4-rt-");
    const boot = ENGINES.libosmos.buildBootCommand(specForEngine(manifest.spec), {
      LLAMACTL_RUNTIME_DIR: rt,
      workloadName: NAME,
    });
    expect(boot.binary).toBe(BINARY);
    expect(boot.args).toStrictEqual([
      "--config",
      join(rt, "workloads", NAME, ".osmos", "osmos.json"),
      "--host",
      "127.0.0.1",
      "--port",
      String(PORT),
    ]);
  });

  test("generates the pinned osmos.json at prepareLaunch", async () => {
    const { manifest } = loadModelHostTemplate(FILE);
    const models = mkTmpDir("llamactl-libosmos-w4-models-");
    const rt = mkTmpDir("llamactl-libosmos-w4-rt-");
    const stub = join(mkTmpDir("llamactl-libosmos-w4-bin-"), "osmos-api");
    writeFileSync(stub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dirname(stub), "osmos-serve"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    mkdirSync(dirname(join(models, REL)), { recursive: true });
    writeFileSync(join(models, REL), "");
    mkdirSync(dirname(join(models, PICKS)), { recursive: true });
    writeFileSync(join(models, PICKS), "");
    mkdirSync(join(models, DRAFTER), { recursive: true });
    writeFileSync(join(models, DRAFTER, "dspark.json"), "");
    writeFileSync(join(models, DRAFTER, "dspark.bin"), "");
    const spec = { ...specForEngine(manifest.spec), binary: stub };
    expect(ENGINES.libosmos.validateSpec(spec)).toEqual({ ok: true });
    await ENGINES.libosmos.prepareLaunch!(spec, {
      LLAMACTL_MODELS_DIR: models,
      LLAMACTL_RUNTIME_DIR: rt,
      workloadName: NAME,
    });
    const configPath = join(rt, "workloads", NAME, ".osmos", "osmos.json");
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toStrictEqual({
      pack: basename(REL, ".gguf"),
      model: resolve(models, REL),
      picks: resolve(models, PICKS),
      drafter: resolve(models, DRAFTER),
      drafted_budget_gib: 102,
      max_context: 66560,
      parallel: 1,
      no_guess: true,
    });
  });

  test("pins the W4 memory plan and what reaches the engine layer", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    expect(manifest.spec.resources).toEqual(RESOURCES);
    const engineSpec = specForEngine(manifest.spec);
    expect(engineSpec.resources).toEqual({ expectedMemoryGiB: 112 });
    // residentGiB and diskBackedGiB are admission metadata and env is applied
    // by the reconciler: neither may leak into the engine-facing spec.
    expect(Object.keys(engineSpec).sort((a, b) => a.localeCompare(b))).toStrictEqual([
      "binary",
      "endpoint",
      "engine",
      "extraArgs",
      "hostedModels",
      "readiness",
      "resources",
      "timeoutSeconds",
    ]);
  });

  test("claims its name, z13 port and IQ1_S carrier group uniquely", () => {
    const { manifest } = loadModelHostTemplate(FILE);
    expect(fileClaimingName(NAME)).toEqual([FILE]);
    expect(filesClaimingNodePort("z13", PORT)).toEqual([FILE]);
    expect(modelRunsTargetingRel(REL)).toEqual([]);
    expect(RESERVED_PORTS).not.toContain(manifest.spec.endpoint.port);
    const entries = carriers((doc) => hostedModelRels(doc).includes(REL));
    expect(entries.map((entry) => entry.file).sort()).toStrictEqual(
      [FILE, IQ1S_ARM_FILE, IQ1S_BASELINE_FILE].sort(),
    );
    expectArmGroup(entries, 3);
  });

  test("pins provenance in the leading header comment", () => {
    const { header } = loadModelHostTemplate(FILE);
    for (const pin of HEADER_PINS) {
      expect(header).toContain(pin);
    }
    expect(header).not.toContain("catalog follow-up");
  });
});

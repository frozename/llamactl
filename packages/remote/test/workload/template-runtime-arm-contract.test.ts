/**
 * Part of frozename/llamactl#557. Generic pin of the runtime-arm design
 * contract: every ModelHost template labelled llamactl.io/runtime-arm is one
 * disabled arm of a catalog model joined by rel.
 */
import { catalog } from "@llamactl/core";
import { describe, expect, test } from "bun:test";
import { basename, isAbsolute } from "node:path";

import {
  asRecord,
  fileClaimingName,
  filesClaimingNodePort,
  loadModelHostTemplate,
  RESERVED_PORTS,
  templateDocs,
} from "./template-arms.js";

const RUNTIME_ARM_LABEL = "llamactl.io/runtime-arm";
const BACKEND_LABEL = "llamactl.io/backend";
const QUALIFICATION_LABEL = "llamactl.io/qualification";
const RESIDENCY_GROUP_LABEL = "llamactl.io/residency-group";
const RESIDENCY_GROUP = "z13-large-gpu";

// A runtime arm is tier 0 (llamacpp) or tier 1 (libosmos): Maya (strata) is
// deferred and the Gufo shims stay llamacpp, so no other engine may carry the
// label. Each engine ships one server argv0.
const ARM_BINARIES: Readonly<Record<string, string>> = {
  libosmos: "osmos-api",
  llamacpp: "llama-server",
};
const ARM_BACKENDS: ReadonlySet<string> = new Set(["hip", "vulkan"]);
const MIN_ARM_TEMPLATES = 10;

type CatalogRow = NonNullable<ReturnType<typeof catalog.findByRel>>;

type LoadedManifest = ReturnType<typeof loadModelHostTemplate>["manifest"];

interface ArmTemplate {
  file: string;
  name: string | null;
  engine: string | null;
  binary: string | null;
  binaryNames: unknown;
  enabled: unknown;
  backend: string | null;
  group: string | null;
  qualification: string | null;
  rels: readonly string[];
  node: string | null;
  port: number | null;
  row: CatalogRow | null;
  manifest: LoadedManifest | null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function labelOf(doc: Record<string, unknown> | null, key: string): string | null {
  return str(asRecord(asRecord(doc?.["metadata"])?.["labels"])?.[key]);
}

function hostedRels(spec: Record<string, unknown> | null): string[] {
  const hosted = spec?.["hostedModels"];
  if (!Array.isArray(hosted)) return [];
  const rels: string[] = [];
  for (const entry of hosted) {
    const rel = str(asRecord(entry)?.["rel"]);
    if (rel !== null) rels.push(rel);
  }
  return rels;
}

function armLabelOf(doc: Record<string, unknown>): string | null {
  return doc["kind"] === "ModelHost" ? labelOf(doc, RUNTIME_ARM_LABEL) : null;
}

/** Sorted, distinct template files that declare a non-empty runtime-arm label. */
function collectArmFiles(): string[] {
  const files = new Set<string>();
  for (const { file, doc } of templateDocs()) {
    if (armLabelOf(doc) === null) continue;
    files.add(file);
  }
  return [...files].sort();
}

// loadModelHostTemplate asserts, so a malformed template is captured here and
// reported as an offender by the cases below instead of aborting the module.
function loadQuietly(file: string): ReturnType<typeof loadModelHostTemplate> | null {
  try {
    return loadModelHostTemplate(file);
  } catch {
    return null;
  }
}

function buildArm(file: string): ArmTemplate {
  const loaded = loadQuietly(file);
  const manifest = loaded === null ? null : loaded.manifest;
  const doc = loaded === null ? null : asRecord(loaded.raw);
  const spec = asRecord(doc?.["spec"]);
  const rels = hostedRels(spec);
  const singleRel = rels.length === 1 ? (rels[0] ?? null) : null;
  return {
    file,
    name: str(asRecord(doc?.["metadata"])?.["name"]),
    engine: str(spec?.["engine"]),
    binary: str(spec?.["binary"]),
    binaryNames: spec?.["binaryNames"],
    enabled: spec?.["enabled"],
    backend: labelOf(doc, BACKEND_LABEL),
    group: labelOf(doc, RESIDENCY_GROUP_LABEL),
    qualification: labelOf(doc, QUALIFICATION_LABEL),
    rels,
    node: str(spec?.["node"]),
    port: num(asRecord(spec?.["endpoint"])?.["port"]),
    // scope "builtin" keeps a custom catalog in the environment from leaking in.
    row: singleRel === null ? null : catalog.findByRel(singleRel, { scope: "builtin" }),
    manifest,
  };
}

const ARM_FILES: readonly string[] = collectArmFiles();
const ARMS: readonly ArmTemplate[] = ARM_FILES.map((file) => buildArm(file));

function engineSet(): Set<string> {
  const engines = new Set<string>();
  for (const arm of ARMS) {
    if (arm.engine !== null) engines.add(arm.engine);
  }
  return engines;
}

function describeArm(arm: ArmTemplate): string {
  return `${arm.file} (arm ${String(arm.engine)})`;
}

describe("runtime-arm template contract", () => {
  test("C1 finds the arm templates and both engine arms are represented", () => {
    const offenders: string[] = [];
    if (ARM_FILES.length < MIN_ARM_TEMPLATES) {
      offenders.push(
        `expected at least ${String(MIN_ARM_TEMPLATES)} runtime-arm templates, found ${String(
          ARM_FILES.length,
        )}`,
      );
    }
    const engines = engineSet();
    for (const engine of Object.keys(ARM_BINARIES)) {
      if (!engines.has(engine)) offenders.push(`no ${engine} runtime-arm template`);
    }
    expect(offenders).toEqual([]);
  });

  test("C2 every arm parses as a ModelHost manifest and is committed disabled", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      if (arm.manifest === null) {
        offenders.push(`${arm.file} does not parse as a ModelHost manifest`);
        continue;
      }
      if (arm.enabled !== false || arm.manifest.spec.enabled) {
        offenders.push(`${arm.file} spec.enabled is ${String(arm.enabled)}, expected false`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C3 every arm runs an engine that has a runtime adapter", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      if (arm.engine === null || !Object.hasOwn(ARM_BINARIES, arm.engine)) {
        offenders.push(`${describeArm(arm)} engine must be llamacpp or libosmos`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C4 every arm pins an absolute engine binary by its own basename", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      const binary = arm.binary;
      if (binary === null) {
        offenders.push(`${describeArm(arm)} has no spec.binary`);
        continue;
      }
      if (!isAbsolute(binary)) offenders.push(`${describeArm(arm)} binary ${binary} is relative`);
      const expected = arm.engine === null ? undefined : ARM_BINARIES[arm.engine];
      if (expected === undefined || basename(binary) !== expected) {
        offenders.push(`${describeArm(arm)} binary ${binary} must end in ${String(expected)}`);
      }
      if (arm.binaryNames !== undefined) {
        offenders.push(`${describeArm(arm)} declares spec.binaryNames`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C5 every arm labels its backend and the exclusive residency group", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      if (arm.backend === null || !ARM_BACKENDS.has(arm.backend)) {
        offenders.push(`${describeArm(arm)} backend label must be vulkan or hip`);
      }
      if (arm.group !== RESIDENCY_GROUP) {
        offenders.push(
          `${describeArm(arm)} residency-group is ${String(arm.group)}, expected ${RESIDENCY_GROUP}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C6 every arm hosts exactly one rel and that rel joins a builtin catalog row", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      const rel = arm.rels[0];
      const hosted = arm.manifest?.spec.hostedModels;
      if (arm.rels.length !== 1 || rel === undefined || hosted?.length !== 1) {
        offenders.push(
          `${describeArm(arm)} hosts ${String(arm.rels.length)} rels (${arm.rels.join(", ")}), expected exactly 1`,
        );
        continue;
      }
      if (arm.row === null) offenders.push(`${describeArm(arm)} rel ${rel} joins no row`);
    }
    expect(offenders).toEqual([]);
  });

  test("C7 the joined catalog row declares the arm engine", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      const engines = arm.row?.runtime?.engines;
      if (arm.engine === null || !engines?.includes(arm.engine)) {
        offenders.push(
          `${describeArm(arm)} joined row ${String(arm.row?.id)} engines ${engines?.join(",") ?? "none"}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C8 the joined catalog row names the arm residency group", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      if (arm.row?.residencyGroup !== arm.group) {
        offenders.push(
          `${describeArm(arm)} row residencyGroup ${String(arm.row?.residencyGroup)} vs label ${String(
            arm.group,
          )}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C9 every arm inherits the qualification stage of its catalog row", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      const stage = arm.row?.qualification?.stage;
      if (arm.qualification === null || stage === undefined || arm.qualification !== stage) {
        offenders.push(
          `${describeArm(arm)} qualification label ${String(arm.qualification)} vs row stage ${String(
            stage,
          )}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C10 every arm claims a unique name, a unique node port and no reserved port", () => {
    const offenders: string[] = [];
    for (const arm of ARMS) {
      if (arm.name === null || fileClaimingName(arm.name).length !== 1) {
        offenders.push(`${describeArm(arm)} name ${String(arm.name)} is not claimed uniquely`);
      }
      if (arm.node === null || arm.port === null) {
        offenders.push(`${describeArm(arm)} has no node/port endpoint`);
        continue;
      }
      if (filesClaimingNodePort(arm.node, arm.port).length !== 1) {
        offenders.push(
          `${describeArm(arm)} ${arm.node}:${String(arm.port)} is not claimed uniquely`,
        );
      }
      if (RESERVED_PORTS.includes(arm.port)) {
        offenders.push(`${describeArm(arm)} ${arm.node}:${String(arm.port)} is a reserved port`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("C11 one catalog model with several arms: every libosmos-capable row an arm joins has a libosmos arm", () => {
    const enginesByRel = new Map<string, Set<string>>();
    for (const arm of ARMS) {
      const rel = arm.rels[0];
      if (rel === undefined || arm.engine === null) continue;
      const engines = enginesByRel.get(rel) ?? new Set<string>();
      engines.add(arm.engine);
      enginesByRel.set(rel, engines);
    }

    const offenders: string[] = [];
    let libosmosCapableRows = 0;
    for (const row of catalog.BUILTIN_CATALOG) {
      const engines = row.runtime?.engines;
      if (!engines?.includes("libosmos")) continue;
      const joinedBy = enginesByRel.get(row.rel);
      if (joinedBy === undefined) continue;
      libosmosCapableRows += 1;
      if (!joinedBy.has("libosmos")) {
        offenders.push(
          `catalog row ${row.id} is libosmos-capable but joined only by ${[...joinedBy]
            .sort()
            .join(",")} arms`,
        );
      }
    }
    if (libosmosCapableRows === 0) {
      offenders.push("no libosmos-capable catalog row is joined by any arm");
    }
    expect(offenders).toEqual([]);
  });
});

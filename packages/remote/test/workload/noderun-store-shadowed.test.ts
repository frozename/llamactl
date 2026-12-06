import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import * as store from "../../src/workload/noderun-store.js";

type ShadowedNodeRun = {
  file: string;
  name: string;
  shadowedBy: string;
};

type ListShadowedNodeRuns = (dir?: string) => ShadowedNodeRun[];
type ShadowedNodeRunWarning = (shadowed: ShadowedNodeRun) => string;

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-store-shadowed-"));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: dir,
    LLAMACTL_CONFIG: join(dir, "config-missing"),
    DEV_STORAGE: join(dir, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  dir = "";
});

function writeYaml(targetDir: string, file: string, text: string): void {
  writeFileSync(join(targetDir, file), text, "utf8");
}

function writeCanonicalMacMini(targetDir: string): void {
  writeYaml(
    targetDir,
    "mac-mini.yaml",
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    safetyMarginRatio: 0.7
`,
  );
}

function writeTuningMacMini(targetDir: string): void {
  writeYaml(
    targetDir,
    "mac-mini-tuning.yaml",
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    minResidencySeconds: 600
`,
  );
}

function writeMacMiniFixtures(targetDir: string): void {
  writeCanonicalMacMini(targetDir);
  writeTuningMacMini(targetDir);
}

function writeOtherNodeRun(targetDir: string, file: string): void {
  writeYaml(
    targetDir,
    file,
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: other
spec:
  node: other
  residency:
    minResidencySeconds: 600
`,
  );
}

function listShadowedNodeRunsExport(): unknown {
  return (store as Record<string, unknown>)["listShadowedNodeRuns"];
}

function shadowedNodeRunWarningExport(): unknown {
  return (store as Record<string, unknown>)["shadowedNodeRunWarning"];
}

function requireListShadowedNodeRuns(fn: unknown): ListShadowedNodeRuns {
  if (typeof fn !== "function") throw new Error("listShadowedNodeRuns must be a function");
  return fn as ListShadowedNodeRuns;
}

describe("listShadowedNodeRuns (#519)", () => {
  test("S1 RED: a duplicate tuning file is reported as shadowed by the canonical file", () => {
    writeMacMiniFixtures(dir);
    const fn = listShadowedNodeRunsExport();
    expect(typeof fn).toBe("function");
    const listShadowedNodeRuns = requireListShadowedNodeRuns(fn);

    expect(listShadowedNodeRuns(dir)).toEqual([
      { file: "mac-mini-tuning.yaml", name: "mac-mini", shadowedBy: "mac-mini.yaml" },
    ]);
  });

  test("S2 RED: without a canonical file, duplicates are shadowed by the lowest file name", () => {
    writeOtherNodeRun(dir, "z.yaml");
    writeOtherNodeRun(dir, "a.yaml");
    writeOtherNodeRun(dir, "m.yaml");
    const fn = listShadowedNodeRunsExport();
    expect(typeof fn).toBe("function");
    const listShadowedNodeRuns = requireListShadowedNodeRuns(fn);

    expect(listShadowedNodeRuns(dir)).toEqual([
      { file: "m.yaml", name: "other", shadowedBy: "a.yaml" },
      { file: "z.yaml", name: "other", shadowedBy: "a.yaml" },
    ]);
  });

  test("S3 RED: invalid, non-NodeRun, and non-yaml files do not affect the shadowed report", () => {
    writeMacMiniFixtures(dir);
    writeYaml(
      dir,
      "bad.yaml",
      `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    bogusKnob: 1
`,
    );
    writeYaml(
      dir,
      "model.yaml",
      `apiVersion: llamactl/v1
kind: ModelRun
metadata:
  name: model
spec:
  node: mac-mini
  model: model
`,
    );
    writeYaml(dir, "notes.txt", "not a manifest\n");
    const fn = listShadowedNodeRunsExport();
    expect(typeof fn).toBe("function");
    const listShadowedNodeRuns = requireListShadowedNodeRuns(fn);

    expect(store.listInvalidNodeRuns(dir).map((row) => row.file)).toContain("bad.yaml");
    expect(listShadowedNodeRuns(dir)).toEqual([
      { file: "mac-mini-tuning.yaml", name: "mac-mini", shadowedBy: "mac-mini.yaml" },
    ]);

    const uniqueDir = join(dir, "unique");
    mkdirSync(uniqueDir, { recursive: true });
    writeCanonicalMacMini(uniqueDir);
    expect(listShadowedNodeRuns(uniqueDir)).toEqual([]);
    expect(listShadowedNodeRuns(join(dir, "missing"))).toEqual([]);
  });

  test("S4 RED: the warning names the shadowed file, the canonical file, and the merge remedy", () => {
    const fn = shadowedNodeRunWarningExport();
    expect(typeof fn).toBe("function");
    if (typeof fn !== "function") throw new Error("shadowedNodeRunWarning must be a function");
    const shadowedNodeRunWarning = fn as ShadowedNodeRunWarning;

    expect(
      shadowedNodeRunWarning({
        file: "mac-mini-tuning.yaml",
        name: "mac-mini",
        shadowedBy: "mac-mini.yaml",
      }),
    ).toBe(
      "NodeRun file 'mac-mini-tuning.yaml' sets metadata.name 'mac-mini', which 'mac-mini.yaml' already provides: admission, the residency planner, ranking and the controller read one NodeRun per metadata.name, so this file's spec.budget, spec.residency and spec.infra are ignored; merge it into 'mac-mini.yaml' and delete it",
    );
  });

  test("S6: the report is in code-unit file order even when readdir returns another order", () => {
    writeOtherNodeRun(dir, "a.yaml");
    writeOtherNodeRun(dir, "m.yaml");
    writeOtherNodeRun(dir, "z.yaml");
    writeOtherNodeRun(dir, "B.yaml");
    // APFS already returns sorted names, so feed a reversed order to exercise the sort.
    const reversed = (target: string): string[] => [...readdirSync(target)].sort().reverse();
    expect(reversed(dir)).toEqual(["z.yaml", "m.yaml", "a.yaml", "B.yaml"]);

    expect(store.listShadowedNodeRuns(dir, { readEntries: reversed })).toEqual([
      { file: "a.yaml", name: "other", shadowedBy: "B.yaml" },
      { file: "m.yaml", name: "other", shadowedBy: "B.yaml" },
      { file: "z.yaml", name: "other", shadowedBy: "B.yaml" },
    ]);
  });

  test("S5 guard: listNodeRuns still returns only the canonical mac-mini manifest", () => {
    writeMacMiniFixtures(dir);

    const rows = store.listNodeRuns(dir);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata.name).toBe("mac-mini");
    expect(rows[0]?.spec.residency?.safetyMarginRatio).toBe(0.7);
  });
});

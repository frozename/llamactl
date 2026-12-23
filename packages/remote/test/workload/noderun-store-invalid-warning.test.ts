import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { invalidNodeRunWarnings } from "../../src/residency/procedures.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import * as store from "../../src/workload/noderun-store.js";

type InvalidNodeRunEntry = {
  file: string;
  name: string | null;
  node: string | null;
  error: string;
};
type InvalidNodeRunWarning = (entry: InvalidNodeRunEntry) => string;

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-store-invalid-warning-"));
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

function writeYaml(file: string, text: string): void {
  writeFileSync(join(dir, file), text, "utf8");
}

const INVALID_MIN_RESIDENCY_YAML = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    minResidencySecs: 60
`;

function invalidWarningExport(): unknown {
  return (store as Record<string, unknown>)["invalidNodeRunWarning"];
}

describe("invalidNodeRunWarning (#519)", () => {
  test("S1 RED: the single-entry warning is byte-identical to the residency warning text", () => {
    writeYaml("bad.yaml", INVALID_MIN_RESIDENCY_YAML);
    const entries = store.listInvalidNodeRuns(dir);
    const entry = entries[0];
    expect(entries).toHaveLength(1);
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    const fn = invalidWarningExport();
    expect(typeof fn).toBe("function");
    if (typeof fn !== "function") return;

    const warning = (fn as InvalidNodeRunWarning)(entry);
    const expectedWarnings = invalidNodeRunWarnings("bad", [entry]);
    const expected = expectedWarnings[0];
    expect(expectedWarnings).toHaveLength(1);
    expect(expected).toBeDefined();
    if (expected === undefined) return;

    expect(warning).toBe(expected);
  });

  test("S2 RED: a missing metadata.name or spec.node is rendered as a question mark", () => {
    writeYaml(
      "missing.yaml",
      `apiVersion: llamactl/v1
kind: NodeRun
metadata: {}
spec: {}
`,
    );
    const entries = store.listInvalidNodeRuns(dir);
    const entry = entries[0];
    expect(entries).toHaveLength(1);
    expect(entry).toMatchObject({ name: null, node: null });
    if (entry === undefined) return;
    const fn = invalidWarningExport();
    expect(typeof fn).toBe("function");
    if (typeof fn !== "function") return;

    const warning = (fn as InvalidNodeRunWarning)(entry);

    expect(warning).toContain("metadata.name '?'");
    expect(warning).toContain("spec.node '?'");
  });
});

// Part of #518
import { qualificationOverrides } from "@llamactl/core";
import { embersynth } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { runEmbersynth } from "../src/commands/embersynth.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const UPDATED_AT = "2026-04-01T00:00:00Z";

let tmpDir = "";
let savedEnv: NodeJS.ProcessEnv = {};

const overridesPath = (): string => join(tmpDir, "overrides.tsv");
const configPath = (): string => join(tmpDir, "embersynth.yaml");

beforeEach(() => {
  savedEnv = { ...process.env };
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-cli-embersynth-show-"));
  process.env["DEV_STORAGE"] = tmpDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmpDir, "runtime");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmpDir, "absent-catalog.tsv");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = overridesPath();
  Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  Reflect.deleteProperty(process.env, "LLAMACTL_EMBERSYNTH_CONFIG");
  Reflect.deleteProperty(process.env, "LLAMACTL_SIRIUS_PROVIDERS");
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
  rmSync(tmpDir, { recursive: true, force: true });
});

interface NodeFixture {
  id: string;
  label: string;
  endpoint: string;
  modelId: string;
  priority: number;
}

function nodeFixture(id: string, modelId: string, priority: number): NodeFixture {
  return { id, label: id, endpoint: "https://x.lan:7843/v1", modelId, priority };
}

function writeShowFixture(path: string, nodes: readonly NodeFixture[]): void {
  writeFileSync(path, stringifyYaml(embersynth.EmbersynthConfigSchema.parse({ nodes })), "utf8");
}

function writeOverride(
  rel: string,
  action: "pin" | "applied",
  stage: "experimental" | "candidate" | "validated" | "production" | "degraded",
): void {
  qualificationOverrides.writeQualificationOverride(
    overridesPath(),
    { rel, action, stage, author: "ops", reason: "#518 show fixture" },
    UPDATED_AT,
  );
}

async function runShow(path: string): Promise<{
  result: number;
  stdout: string;
  stderr: string;
}> {
  return await captureProcessStreams(() => runEmbersynth(["show", "--path", path]));
}

function expectedStdout(path: string): string {
  return `${JSON.stringify(embersynth.loadEmbersynthConfig(path), null, 2)}\n`;
}

describe("llamactl embersynth show qualification output", () => {
  test("R1: show names a node serving a pinned degraded rel", async () => {
    const path = configPath();
    writeShowFixture(path, [nodeFixture("agent-gpu1", "deg.gguf", 4)]);
    writeOverride("deg.gguf", "pin", "degraded");

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe("qualification=degraded: node agent-gpu1 serves deg.gguf at priority 4\n");
  });

  test("R2: show names a node serving a pinned experimental rel", async () => {
    const path = configPath();
    writeShowFixture(path, [nodeFixture("agent-gpu1", "exp.gguf", 2)]);
    writeOverride("exp.gguf", "pin", "experimental");

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe(
      "qualification=experimental: node agent-gpu1 serves exp.gguf at priority 2; run `llamactl embersynth sync` to regenerate nodes\n",
    );
  });

  test("R3: show warns in node order for experimental and degraded rels only", async () => {
    const path = configPath();
    writeShowFixture(path, [
      nodeFixture("agent-a", "a.gguf", 1),
      nodeFixture("agent-b", "b.gguf", 2),
      nodeFixture("provider-c", "c.gguf", 10),
      nodeFixture("agent-d", "d.gguf", 4),
      nodeFixture("agent-e", "e.gguf", 5),
    ]);
    writeOverride("c.gguf", "pin", "degraded");
    writeOverride("d.gguf", "pin", "candidate");
    writeOverride("b.gguf", "pin", "validated");
    writeOverride("a.gguf", "pin", "experimental");

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe(
      "qualification=experimental: node agent-a serves a.gguf at priority 1; run `llamactl embersynth sync` to regenerate nodes\n" +
        "qualification=degraded: node provider-c serves c.gguf at priority 10\n",
    );
    expect(stderr).not.toContain("agent-b");
    expect(stderr).not.toContain("agent-d");
    expect(stderr).not.toContain("agent-e");
  });

  test("R4: show names a node whose degraded stage comes from an applied row", async () => {
    const path = configPath();
    writeShowFixture(path, [nodeFixture("agent-gpu1", "deg.gguf", 4)]);
    writeOverride("deg.gguf", "applied", "degraded");

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe("qualification=degraded: node agent-gpu1 serves deg.gguf at priority 4\n");
  });

  test("C1 control: no overrides file leaves show output unchanged", async () => {
    const path = configPath();
    writeShowFixture(path, [
      nodeFixture("agent-a", "a.gguf", 1),
      nodeFixture("provider-c", "c.gguf", 10),
    ]);

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe("");
  });

  test("C2 control: a validated pin wins over an earlier applied degraded row", async () => {
    const path = configPath();
    writeShowFixture(path, [nodeFixture("agent-gpu1", "deg.gguf", 4)]);
    writeOverride("deg.gguf", "applied", "degraded");
    writeOverride("deg.gguf", "pin", "validated");

    const { result, stdout, stderr } = await runShow(path);

    expect(result).toBe(0);
    expect(stdout).toBe(expectedStdout(path));
    expect(stderr).toBe("");
  });

  test("C3 control: a missing show path keeps the existing error", async () => {
    const absent = join(tmpDir, "absent.yaml");

    const { result, stdout, stderr } = await runShow(absent);

    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${absent} does not exist. Run \`llamactl embersynth init\` first.\n`);
    expect(stderr).not.toContain("qualification=");
  });
});

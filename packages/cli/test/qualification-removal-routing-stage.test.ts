import { catalog } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime, runCli } from "./helpers.js";

interface QualRuntime {
  env: NodeJS.ProcessEnv;
  devStorage: string;
  overridesFile: string;
  cleanup: () => void;
}

function makeQualRuntime(): QualRuntime {
  const temp = makeTempRuntime();
  const overridesFile = join(temp.devStorage, "q.tsv");
  const childEnv: NodeJS.ProcessEnv = {
    ...temp.env,
    HOME: temp.devStorage,
    LLAMACTL_CONFIG: join(temp.devStorage, "absent-config"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(temp.devStorage, "absent-custom-catalog.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: overridesFile,
  };
  return {
    env: childEnv,
    devStorage: temp.devStorage,
    overridesFile,
    cleanup: temp.cleanup,
  };
}

function qualFixtures(): { exp: string; plain: string } {
  const rows = catalog.listCatalog("builtin");
  const exp = rows.find((row) => row.qualification?.stage === "experimental")?.rel;
  const plain = rows.find((row) => row.qualification === undefined)?.rel;
  expect(exp, "builtin catalog has an experimental rel").toBeDefined();
  expect(plain, "builtin catalog has an unqualified rel").toBeDefined();
  return { exp: exp!, plain: plain! };
}

function overrideRow(rel: string, action: "pin" | "freeze" | "applied", stage: string): string {
  return `${rel}\t${action}\t${stage}\tops\tseeded\t2026-01-01T00:00:00Z\n`;
}

function removalOutput(line: string, overridesFile: string, stage?: string): string {
  const lines = [line, `overrides: ${overridesFile}`];
  if (stage !== undefined) lines.push(`qualification=${stage}`);
  return `${lines.join("\n")}\n`;
}

describe("llamactl qualification removal routing stage (#518)", () => {
  let qual: QualRuntime;

  beforeEach(() => {
    qual = makeQualRuntime();
  });

  afterEach(() => {
    qual.cleanup();
  });

  test("unpin prints the catalog experimental stage after removing a production pin", () => {
    const { exp } = qualFixtures();
    writeFileSync(qual.overridesFile, overrideRow(exp, "pin", "production"));

    const r = runCli(["qualification", "unpin", exp], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unpinned ${exp}`, qual.overridesFile, "experimental"));
  });

  test("unapply prints the catalog experimental stage after removing a candidate applied row", () => {
    const { exp } = qualFixtures();
    writeFileSync(qual.overridesFile, overrideRow(exp, "applied", "candidate"));

    const r = runCli(["qualification", "unapply", exp], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unapplied ${exp}`, qual.overridesFile, "experimental"));
  });

  test("unpin prints a remaining applied degraded stage after removing a production pin", () => {
    const { plain } = qualFixtures();
    writeFileSync(
      qual.overridesFile,
      overrideRow(plain, "applied", "degraded") + overrideRow(plain, "pin", "production"),
    );

    const r = runCli(["qualification", "unpin", plain], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unpinned ${plain}`, qual.overridesFile, "degraded"));
  });

  test("unpin prints no qualification line when removing the only stage", () => {
    const { plain } = qualFixtures();
    writeFileSync(qual.overridesFile, overrideRow(plain, "pin", "degraded"));

    const r = runCli(["qualification", "unpin", plain], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unpinned ${plain}`, qual.overridesFile));
  });

  test("unpin prints no qualification line for a remaining applied candidate stage", () => {
    const { exp } = qualFixtures();
    writeFileSync(
      qual.overridesFile,
      overrideRow(exp, "pin", "production") + overrideRow(exp, "applied", "candidate"),
    );

    const r = runCli(["qualification", "unpin", exp], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unpinned ${exp}`, qual.overridesFile));
  });

  test("unfreeze never prints a qualification line", () => {
    const { exp } = qualFixtures();
    writeFileSync(qual.overridesFile, overrideRow(exp, "freeze", ""));

    const r = runCli(["qualification", "unfreeze", exp], qual.env);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe(removalOutput(`unfroze ${exp}`, qual.overridesFile));
  });

  test("unpin still refuses a missing pin override", () => {
    const { plain } = qualFixtures();

    const r = runCli(["qualification", "unpin", plain], qual.env);

    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`qualification unpin: no pin override for '${plain}'`);
    expect(r.stdout).toBe("");
  });
});

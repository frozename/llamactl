import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { readFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");

function section(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("docs/self-update.md install-systemd engine-scope require warning", () => {
  test("D1 names the --env remedy for KillMode=mixed installs", () => {
    expect(section()).toContain("`--env=LLAMACTL_ENGINE_SCOPE=require`");
  });

  test("D2 documents warning unless the resolved scope is exactly require", () => {
    expect(section()).toContain(
      "warns, without refusing, unless the `LLAMACTL_ENGINE_SCOPE` value they resolve is exactly `require`",
    );
  });

  test("D3 documents the narrower dry-run warning inputs", () => {
    expect(section()).toContain(
      "Under `--dry-run` the warning considers only `--env` and `--env-file`",
    );
  });

  test("T1 ties the documentation to the install-systemd implementation", () => {
    const source = readFileSync(
      resolve(REPO, "packages/cli/src/commands/agent-install/systemd.ts"),
      "utf8",
    );
    expect(source).toContain("--env=LLAMACTL_ENGINE_SCOPE=require");
    expect(source).toContain("agent install-systemd: warning: --kill-mode=mixed");
  });
});

// Part of #806: docs/self-update.md describes the KillMode guards around unit writes and restarts
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { readFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");

function applySection(): string {
  const start = doc.indexOf("## `--apply`");
  const end = doc.indexOf("## Service managers");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

function managersSection(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("docs/self-update.md KillMode guards", () => {
  test("documents the --apply refusal for a loaded unit with no KillMode", () => {
    expect(applySection()).toContain("a loaded systemd unit reports no `KillMode`");
    const session = readFileSync(
      resolve(REPO, "packages/cli/src/commands/update/session.ts"),
      "utf8",
    );
    expect(session).toContain(
      "reports no KillMode from systemd, so its KillMode/cgroup guard cannot be checked",
    );
  });

  test("documents the KillMode re-check right before the controller stop and agent restart", () => {
    expect(applySection()).toContain("reads the unit from systemd again");
    expect(applySection()).toContain("loaded at preflight");
    const procedure = readFileSync(
      resolve(REPO, "packages/cli/src/commands/update/procedure.ts"),
      "utf8",
    );
    expect(procedure).toContain("(it was loaded at preflight)");
    expect(procedure).toContain("refusing to stop ${controller.name}");
    expect(procedure).toContain("refusing to restart ${ctx.agent.name}");
  });

  test("documents the install-systemd re-check right before the unit write", () => {
    expect(managersSection()).toContain("right before it writes the unit");
    expect(managersSection()).toContain("can no longer be read from systemd");
    const systemd = readFileSync(
      resolve(REPO, "packages/cli/src/commands/agent-install/systemd.ts"),
      "utf8",
    );
    expect(systemd).toContain("(it was loaded at the first check)");
    expect(systemd).toContain("Last point where a refusal is free");
  });

  test("documents deploy-node --kill-mode=mixed", () => {
    expect(managersSection()).toContain("`llamactl deploy-node <name> --kill-mode=mixed`");
    expect(managersSection()).toContain("`&killMode=mixed`");
    const deploy = readFileSync(resolve(REPO, "packages/cli/src/commands/deploy.ts"), "utf8");
    expect(deploy).toContain("&killMode=mixed");
    expect(deploy).toContain("--kill-mode=process|mixed");
  });
});

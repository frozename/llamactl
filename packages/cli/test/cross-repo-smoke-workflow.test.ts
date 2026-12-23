import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { existsSync, readdirSync, readFileSync } from "../src/safe-fs.js";

/**
 * Pins the llamactl tier of .github/workflows/cross-repo-smoke.yml (#334).
 * bun reads bunfig.toml, and with it the storage-sandbox test preload, only
 * from the directory it runs in. The tier must therefore run each package
 * from its own directory, as check.yml does, and never a bare `bun test`
 * from the repo root.
 *
 * Also pins the nova tier (#1695). Every consumer resolves nova from npm, so
 * the nova checkout serves only nova's own tests, at main like the other
 * siblings. nova's packages resolve each other through their dist/ entry
 * points, so the tier builds nova before its tests run. The build sits in the
 * script, not the workflow, so a local run never tests a stale dist/. The
 * build also emits compiled test copies under dist/test without their
 * fixtures, so the tier runs nova's own `test` script, which names the source
 * test directories, rather than a bare `bun test`. Pure file reads: no clock,
 * process or network.
 */

interface WorkflowStep {
  env?: Record<string, string>;
  name?: string;
  run?: string;
  with?: Record<string, string>;
  "working-directory"?: string;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
  "timeout-minutes"?: number;
}

interface Workflow {
  jobs: Record<string, WorkflowJob>;
}

const REPO_ROOT = join(import.meta.dir, "../../..");
// The llamactl tier is every step after the one that runs the sibling tiers.
const SIBLING_TIERS_STEP = "Run cross-repo smoke";
const ROOT_RUN = "llamactl :: bun test ./packages/policy ./scripts ./tests ./tools";
const SIBLINGS = ["frozename/nova", "frozename/sirius-gateway", "frozename/embersynth"];
const NOVA_TIER = /^run_tier 'NOVA'\s+"\$NOVA_DIR"\s+1 bash -c 'bun run build && bun run test'$/m;

function loadJob(file: string, job: string): WorkflowJob {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows", file), "utf8");
  const workflow = parseYaml(text) as Workflow;
  const loaded = workflow.jobs[job];
  if (loaded === undefined) {
    throw new Error(`${file} has no jobs.${job}`);
  }
  return loaded;
}

function loadSteps(file: string, job: string): WorkflowStep[] {
  const steps = loadJob(file, job).steps;
  if (steps === undefined) {
    throw new Error(`${file} has no jobs.${job}.steps`);
  }
  return steps;
}

function loadTimeout(file: string, job: string): number {
  const minutes = loadJob(file, job)["timeout-minutes"];
  if (typeof minutes !== "number") {
    throw new Error(`${file} has no numeric jobs.${job}.timeout-minutes`);
  }
  return minutes;
}

function siblingTiersIndex(steps: WorkflowStep[]): number {
  const siblings = steps.findIndex((step) => step.name === SIBLING_TIERS_STEP);
  if (siblings < 0) {
    throw new Error(`cross-repo-smoke.yml has no "${SIBLING_TIERS_STEP}" step`);
  }
  return siblings;
}

function tierSteps(): WorkflowStep[] {
  const steps = loadSteps("cross-repo-smoke.yml", "smoke");
  return steps.slice(siblingTiersIndex(steps) + 1);
}

// The checkouts, Bun setup and installs that run before the sibling tiers.
function setupSteps(): WorkflowStep[] {
  const steps = loadSteps("cross-repo-smoke.yml", "smoke");
  return steps.slice(0, siblingTiersIndex(steps));
}

// One "<working-directory> :: <command>" entry per non-empty run line.
function commands(steps: WorkflowStep[]): string[] {
  return steps.flatMap((step) =>
    (step.run ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => `${step["working-directory"] ?? ""} :: ${line}`),
  );
}

function isBareRootRun(command: string): boolean {
  if (!command.startsWith("llamactl :: bun test")) {
    return false;
  }
  const paths = command.slice("llamactl :: bun test".length).trim().split(/\s+/);
  return (
    paths[0] === "" ||
    paths.some((p) => !p.startsWith("./") || /^\.\/packages\/(?:cli|remote)(?:\/|$)/.test(p))
  );
}

describe("cross-repo-smoke llamactl tier", () => {
  test("runs no bare bun test from the llamactl root", () => {
    const tier = commands(tierSteps());
    expect(tier.length).toBeGreaterThan(0);
    expect(tier.filter((command) => isBareRootRun(command))).toEqual([]);
  });

  test("runs every package test command check.yml runs", () => {
    const tier = commands(tierSteps());
    const check = commands(
      loadSteps("check.yml", "check").filter(
        (step) => step.name?.startsWith("Test packages/") === true,
      ),
    );
    expect(check.length).toBeGreaterThanOrEqual(8);
    expect(check.filter((command) => !tier.includes(command))).toEqual([]);
  });

  test("runs each package that has a bunfig.toml from its own directory", () => {
    const tier = commands(tierSteps());
    const withBunfig = readdirSync(join(REPO_ROOT, "packages"))
      .filter((name) => existsSync(join(REPO_ROOT, "packages", name, "bunfig.toml")))
      .sort();
    expect(withBunfig).toContain("cli");
    expect(withBunfig).toContain("remote");
    const missing = withBunfig.filter(
      (name) => !tier.includes(`llamactl :: bun run --cwd packages/${name} test`),
    );
    expect(missing).toEqual([]);
  });

  test("keeps the tests outside the packages in one explicit-path root run", () => {
    expect(commands(tierSteps())).toContain(ROOT_RUN);
  });

  test("keeps LLAMACTL_SKIP_MDNS_TESTS=1 on every tier test step", () => {
    const testSteps = tierSteps().filter((step) => step.run !== undefined);
    expect(testSteps.length).toBeGreaterThan(0);
    const unset = testSteps
      .filter((step) => step.env?.["LLAMACTL_SKIP_MDNS_TESTS"] !== "1")
      .map((step) => step.name);
    expect(unset).toEqual([]);
  });
});

describe("cross-repo-smoke nova tier", () => {
  test("checks nova out at main, as the other siblings", () => {
    const checkouts = loadSteps("cross-repo-smoke.yml", "smoke").filter(
      (step) => step.with?.["repository"] !== undefined,
    );
    const refs = checkouts.map(
      (step) => `${step.with?.["repository"] ?? ""}@${step.with?.["ref"] ?? ""}`,
    );
    expect(refs).toEqual(SIBLINGS.map((repository) => `${repository}@main`));
  });

  test("installs nova before the sibling tiers run", () => {
    const setup = commands(setupSteps());
    expect(setup.filter((command) => command.startsWith("nova :: bun install"))).toHaveLength(1);
  });

  test("builds nova in its tier, then runs nova's own test script, not a bare bun test", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts/smoke-cross-repo.sh"), "utf8");
    expect(script).toMatch(NOVA_TIER);
  });
});

describe("cross-repo-smoke job", () => {
  // The llamactl tier alone runs every package test command check.yml runs,
  // and the sibling tiers run before it, so the smoke job needs at least the
  // check job's time budget.
  test("gives the smoke job at least check.yml's job timeout", () => {
    expect(loadTimeout("cross-repo-smoke.yml", "smoke")).toBeGreaterThanOrEqual(
      loadTimeout("check.yml", "check"),
    );
  });
});

import { EXIT_TABLE } from "@cell/contract";
import { type CheckClass, interpretExit, interpretRunner, type RunnerCase } from "@cell/sdk";
import { expect, test } from "bun:test";

const cli = [
  "ran-test-0",
  "ran-test-1",
  "ran-lint-0",
  "ran-lint-1",
  "ran-lint-2",
  "ran-any-2",
  "oos-test-2",
  "oos-lint-3",
  "oos-any-3",
  "bun-crash-133",
  "sigterm-143",
  "sigint-130-code",
  "rc-127-with-output",
  "rc-127-empty",
  "notrun-75-bare",
  "notrun-75-precedence",
  "usage-llamactl",
  "timeout-no-marker",
  "timeout-marker-indented",
  "py-nested-traceback-then-summary",
  "py-check-traceback",
  "py-open-failure-not-first",
  "v1-defer-pool",
  "v1-defer-guard",
  "v1-defer-contract",
  "v1-defer-transport",
  "v1-defer-preempted",
  "v1-defer-client-error",
  "v1-timeout-test",
  "v1-timeout-typecheck",
] as const;

const interpreter = [
  "ran-typecheck-0",
  "ran-typecheck-1",
  "ran-typecheck-2",
  "oos-typecheck-3",
  "oom-137",
  "py-frozen-traceback",
  "py-client-crash",
  "py-client-crash-rc0",
  "py-client-crash-colored",
  "bun-client-uncaught-rc1",
  "defer-saturated",
  "defer-trimmed-reason",
  "defer-lock",
  "usage-prefixed",
  "usage-plain",
  "timeout-marker",
  "timeout-marker-typecheck",
  "py-open-errno2",
  "py-open-errno1-after-client-line",
  "py-fatal-startup",
  "py-bare-permission",
  "v1-defer-line-wrong-rc",
] as const;

const caller = {
  "runner-disabled": "disabled",
  "runner-client-missing": "client_missing",
  "runner-client-signaled": "signaled",
  "runner-deadline": "deadline",
  "runner-abort": "abort",
} as const satisfies Record<string, RunnerCase>;

test("all pinned exit-table rows have interpreter parity and one evidence classification", () => {
  const fixtures = EXIT_TABLE.map(({ id }) => id);
  expect(fixtures).toHaveLength(57);
  expect(new Set(fixtures).size).toBe(57);
  const classified = [...cli, ...interpreter, ...Object.keys(caller)];
  expect(classified).toHaveLength(57);
  expect(classified.sort()).toEqual(fixtures.toSorted());
  let runnerRows = 0;
  for (const row of EXIT_TABLE) {
    if (row.verify_via === "runner") {
      const outcome = caller[row.id as keyof typeof caller];
      expect(outcome, row.id).toBeDefined();
      const actual: unknown = interpretRunner(outcome);
      expect(actual, row.id).toEqual(row.penumbra_verdict);
      runnerRows++;
    } else {
      expect(row.rc, row.id).not.toBeNull();
      const checkClass = row.argv_class === "any" ? undefined : (row.argv_class as CheckClass);
      const actual: unknown = interpretExit(row.rc!, row.text, checkClass);
      expect(actual, row.id).toEqual(row.penumbra_verdict);
    }
  }
  expect(runnerRows).toBe(5);
  expect(fixtures.length - runnerRows).toBe(52);
  process.stdout.write(
    `D34 exit-table coverage: ${String(fixtures.length)} unique IDs, ${String(fixtures.length - runnerRows)} interpreter rows, ${String(runnerRows)} runner rows; ${String(cli.length)} CLI-reachable, ${String(interpreter.length)} interpreter-only, ${String(Object.keys(caller).length)} caller-side\n`,
  );
});

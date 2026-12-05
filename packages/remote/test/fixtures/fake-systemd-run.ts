// A stand-in for /usr/bin/systemd-run used by the #806 phase 3 ModelRun scope
// tests. It is only ever passed as the literal launcher's `systemdRunPath`, so
// PATH is never consulted. The first invocation re-execs bash with argv0
// `systemd-run`, so the real pid-identity resolvers match the wrapper
// expectation without a processCommand stub.

import { dirname, join } from "node:path";

import { guardSh } from "../../../core/test/fake-lifetime-guard.js";
import { writeFileSync } from "../../src/safe-fs.js";

export type FakeSystemdRunMode = "ok" | "collision" | "hang" | "term-exit-1";

// #335: the hanging modes loop only while the owning test runner lives, and
// for a bounded time, so a runner killed before its afterAll cannot orphan
// them.
function body(mode: FakeSystemdRunMode, ownerPid: number): string {
  switch (mode) {
    case "hang":
      return `${guardSh(ownerPid)} sleep 0.05; done\n`;
    case "term-exit-1":
      return `trap 'exit 1' TERM\n${guardSh(ownerPid)} sleep 0.05; done\n`;
    case "ok":
    case "collision":
      return BODY[mode];
  }
}

const BODY: Record<"ok" | "collision", string> = {
  ok: 'echo "Running scope as unit: ${unit}.scope" >&2\nexec "$@"\n',
  collision:
    'echo "Failed to start transient scope unit: Unit ${unit}.scope was already loaded or has a fragment file." >&2\nexit 1\n',
};

export function writeFakeSystemdRun(
  dir: string,
  mode: FakeSystemdRunMode,
  ownerPid: number = process.pid,
): string {
  const script = [
    "#!/bin/bash",
    'if [ -z "$__FAKE_SDRUN" ]; then export __FAKE_SDRUN=1; exec -a systemd-run /bin/bash "$0" "$@"; fi',
    "unset __FAKE_SDRUN",
    'unit=""; while [ $# -gt 0 ]; do case "$1" in --unit=*) unit="${1#--unit=}";; --) shift; break;; esac; shift; done',
    body(mode, ownerPid),
  ].join("\n");
  const path = join(dir, `fake-systemd-run-${mode}.sh`);
  writeFileSync(path, script, { mode: 0o755 });
  return dirname(path) === dir ? path : join(process.cwd(), path);
}

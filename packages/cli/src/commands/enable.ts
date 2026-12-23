import { required } from "../required.js";
import { setManagedWorkloadEnabled, setWorkloadEnabled } from "./setEnabled.js";

const USAGE = `Usage: llamactl enable <workload> [--managed --node <owner>]

Set spec.enabled = true on the workload manifest and re-apply so the
server starts.

After a successful enable whose rel's routing stage (the catalog stage with
qualification pin/applied overrides, #518) is experimental or degraded, it
prints a 'qualification: <stage> (<detail>)' line. A ModelRun is keyed by
spec.target.value and a ModelHost by its first hostedModels rel. --managed
enable prints no such line.

Before the result line, even before a refusal, enabling a ModelRun that is not
a spec.gateway manifest, or a ModelHost, prints advisory
'enable: warning: <text>' lines on stderr. There is one for each NodeRun named
after the manifest's spec.node, or with that spec.node, whose spec.budget or
spec.residency is keyed by a metadata.name that differs from its spec.node,
then one when the NodeRun named after spec.node sets spec.budget.memoryGiB
next to spec.residency.safetyMarginRatio, which makes the ratio inert. The
warnings never change the exit code, and --managed enable prints none.
`;

// Part of #518: the operator-facing gloss on the routing stage. Kept local —
// workload.ts is owned by #1303.
function qualificationDetail(stage: "experimental" | "degraded"): string {
  return stage === "experimental"
    ? "served only on an exact model pin"
    : "served but ranked behind healthy routes";
}

export async function runEnable(
  args: string[],
  deps: { setWorkloadEnabled?: typeof setWorkloadEnabled } = {},
): Promise<number> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    process.stdout.write(USAGE);
    return args.length === 0 ? 1 : 0;
  }
  const name = required(args[0]);
  const setEnabled = args.includes("--managed")
    ? setManagedWorkloadEnabled
    : (deps.setWorkloadEnabled ?? setWorkloadEnabled);
  const result = await setEnabled(name, true);
  // Part of #519: advisory knob-scope warnings, printed before the result line
  // so they precede an admission refusal too.
  for (const warning of result.warnings ?? []) {
    process.stderr.write(`enable: warning: ${warning}\n`);
  }
  if (result.message) {
    (result.code === 0 ? process.stdout : process.stderr).write(result.message);
  }
  if (result.code === 0 && result.qualificationStage !== undefined) {
    process.stdout.write(
      `  qualification: ${result.qualificationStage} (${qualificationDetail(result.qualificationStage)})\n`,
    );
  }
  return result.code;
}

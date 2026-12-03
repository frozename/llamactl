import { required } from "../required.js";
import { setManagedWorkloadEnabled, setWorkloadEnabled } from "./setEnabled.js";

const USAGE = `Usage: llamactl enable <workload> [--managed --node <owner>]

Set spec.enabled = true on the workload manifest and re-apply so the
server starts.
`;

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
  return result.code;
}

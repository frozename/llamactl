import { env, profile } from "@llamactl/core";

import { getGlobals, getNodeClient, isLocalDispatch } from "../dispatcher.js";

interface ParsedFlags {
  mode: "eval" | "json";
}

function parse(args: string[]): ParsedFlags | { error: string } {
  let mode: ParsedFlags["mode"] = "eval";
  for (const arg of args) {
    switch (arg) {
      case "--eval":
        mode = "eval";
        break;
      case "--json":
        mode = "json";
        break;
      default:
        return { error: `Unknown flag for env: ${arg}` };
    }
  }
  return { mode };
}

export async function runEnv(args: string[]): Promise<number> {
  const parsed = parse(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  let resolved: ReturnType<typeof env.resolveMachineEnv>;
  if (isLocalDispatch()) {
    resolved = env.resolveMachineEnv();
  } else {
    try {
      resolved = await getNodeClient().env.query();
    } catch (err) {
      process.stderr.write(
        `env: remote call to '${getGlobals().nodeName ?? ""}' failed: ${(err as Error).message}\n`,
      );
      return 1;
    }
  }
  // Older agents return only the resolved environment.
  const summary =
    Object.hasOwn(resolved, "LLAMA_CPP_MACHINE_PLATFORM") &&
    profile.formatMachineSummary({
      platform: resolved.LLAMA_CPP_MACHINE_PLATFORM,
      memoryBytes:
        resolved.LLAMA_CPP_MACHINE_MEMORY_BYTES === "unknown"
          ? null
          : Number(resolved.LLAMA_CPP_MACHINE_MEMORY_BYTES),
      memoryTier: resolved.LLAMA_CPP_MACHINE_MEMORY_TIER,
      profile: resolved.LLAMA_CPP_MACHINE_PROFILE,
      profileSource: resolved.LLAMA_CPP_MACHINE_PROFILE_SOURCE,
    });
  if (parsed.mode === "json") {
    if (summary) process.stderr.write(`machine: ${summary}\n`);
    process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
    return 0;
  }

  if (summary) process.stdout.write(`# machine: ${summary}\n`);
  process.stdout.write(env.formatEvalScript(resolved));
  return 0;
}

import { ExecArgsSchema } from "@cell/contract";
import { createHash, randomUUID } from "node:crypto";

import type { StreamCommandRequest } from "./process.js";
import type { SpawnInArgs } from "./types.js";

import { INVOCATION_ENVIRONMENT_NAME, isAllowedCommandEnvironment } from "./environment.js";
import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { containerCwd } from "./paths.js";

type StreamInput = NonNullable<StreamCommandRequest["stdin"]>;
export type ExecutionArgs<Input extends StreamInput = StreamInput> = Omit<SpawnInArgs, "stdin"> & {
  readonly stdin: Input | null;
};

export function invocationMarker(execId: string): string {
  return `cell-exec-${createHash("sha256").update(execId).digest("hex")}`;
}

export function execCommand(
  args: ExecutionArgs,
  container: string,
  baseEnvironment: Readonly<Record<string, string>>,
  envAllowlist: ReadonlySet<string>,
  envFile: string,
): Pick<StreamCommandRequest, "argv" | "env" | "metricsMarker" | "streamsClosedMarker"> {
  const cwd = validateSpawnArgs(args, envAllowlist);
  const metricsMarker = `cell-metrics-${randomUUID()}`;
  const argv = [
    "exec",
    ...(args.stdin === null ? [] : ["--interactive"]),
    "--user=1000:1000",
    "--workdir",
    cwd,
  ];
  const env = { ...baseEnvironment };
  // Client values travel by env file: argv values would show in host process listings,
  // and the Podman client process environment is read by Podman itself.
  if (Object.keys(args.env).length > 0) argv.push("--env-file", envFile);
  argv.push("--env", INVOCATION_ENVIRONMENT_NAME);
  env[INVOCATION_ENVIRONMENT_NAME] = invocationMarker(args.execId);
  argv.push(
    container,
    "setsid",
    "/bin/sh",
    "-c",
    EXEC_WRAPPER,
    "cell-exec",
    metricsMarker,
    ...args.argv,
  );
  return { argv, env, metricsMarker, streamsClosedMarker: `${metricsMarker}:streams-closed` };
}

function validateSpawnArgs(args: ExecutionArgs, envAllowlist: ReadonlySet<string>): string {
  // Resolving this path inside the isolation unit keeps symlink targets within the container boundary.
  const cwd = containerCwd(args.cwd);
  const checked = ExecArgsSchema.safeParse({
    execId: args.execId,
    argv: args.argv,
    cwd: args.cwd,
    env: args.env,
    timeoutS: args.limits.timeoutS,
    outputMaxBytes: args.limits.outputMaxBytes,
  });
  if (!checked.success || !isAllowedCommandEnvironment(args.env, envAllowlist))
    throw new Error("invalid command environment or arguments");
  return cwd;
}

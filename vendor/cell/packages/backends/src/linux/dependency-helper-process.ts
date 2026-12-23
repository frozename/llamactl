import { PrepareInputError } from "@cell/executor";
import { fileURLToPath } from "node:url";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { type DependencyAction, dependencyExit } from "./dependency-helper.js";
import { inputOutputCap, inputRejections } from "./dependency-inputs.js";
import { HelperIdentityChanged } from "./helper-entry-validation.js";
import { text } from "./validation.js";

export interface DependencyCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

export interface DependencyHelperCommands extends DependencyCommands {
  readonly launcher: HelperLauncher;
}

export const dependencyHelperSource = fileURLToPath(
  new URL("./dependency-helper.ts", import.meta.url),
);

export async function runDependencyHelper(
  commands: DependencyHelperCommands,
  action: DependencyAction,
  args: string[],
  options: { readonly body?: unknown; readonly signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: Uint8Array }> {
  let argv: string[];
  try {
    argv = commands.launcher.argv("dependency", action, args);
  } catch (error) {
    if (!(error instanceof HelperIdentityChanged)) throw error;
    return { code: dependencyExit.unavailable, stdout: new Uint8Array() };
  }
  const result = await commands.run(
    commands.base(argv, {
      timeoutMs: action === "publish" || action === "verify" ? 300_000 : 60_000,
      outputMaxBytes: action === "inputs" ? inputOutputCap + 1024 : 4096,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.body === undefined
        ? {}
        : { stdin: new TextEncoder().encode(JSON.stringify(options.body)) }),
    }),
  );
  if (result.timedOut || result.outputLimitReached || options.signal?.aborted === true)
    return { code: dependencyExit.unavailable, stdout: new Uint8Array() };
  if (action === "inputs" && result.code === dependencyExit.reject) {
    const message = text(result.stderr);
    throw new PrepareInputError(
      inputRejections.has(message) ? message : "Invalid dependency inputs",
    );
  }
  return { code: result.code, stdout: result.stdout };
}

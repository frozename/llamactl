import { type CommandResult, podmanFailure } from "./process.js";

export function requireProbeCommand(
  operation: string,
  result: CommandResult,
  truncationMessage?: string,
): void {
  if (result.code !== 0) throw podmanFailure(operation, result);
  if (result.outputLimitReached && truncationMessage !== undefined)
    throw new Error(truncationMessage);
}

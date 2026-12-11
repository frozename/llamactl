import type { CheckClass } from "./exit.js";

export type ClientOptions = {
  worktree: string;
  cwd: string;
  checkClass: CheckClass;
  tag: string;
  argv: [string, ...string[]];
  timeoutS?: number;
};

function isPathText(value: string): boolean {
  return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

function isWorkspaceCwd(value: string): boolean {
  return (
    value === "." ||
    (isPathText(value) &&
      !value.includes("\\") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."))
  );
}

function isCheckClass(value: string | undefined): value is CheckClass {
  return value === "test" || value === "typecheck" || value === "lint" || value === "build";
}

function readTimeout(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const timeout = Number(value);
  return Number.isSafeInteger(timeout) ? timeout : undefined;
}

export function parseClientOptions(input: readonly string[]): ClientOptions | undefined {
  const [verb, worktreeFlag, worktree, cwdFlag, cwd, classFlag, checkClass, ...tail] = input;
  if (
    verb !== "run" ||
    worktreeFlag !== "--worktree" ||
    cwdFlag !== "--cwd" ||
    classFlag !== "--class" ||
    worktree === undefined ||
    !worktree.startsWith("/") ||
    !isPathText(worktree) ||
    cwd === undefined ||
    !isWorkspaceCwd(cwd) ||
    !isCheckClass(checkClass)
  )
    return undefined;

  return parseTail({ worktree, cwd, checkClass }, tail);
}

function parseTail(
  base: Pick<ClientOptions, "worktree" | "cwd" | "checkClass">,
  tail: readonly string[],
): ClientOptions | undefined {
  const [localFlag, local, shadowFlag, shadow, ...options] = tail;
  if (
    localFlag !== "--local" ||
    local !== "defer" ||
    shadowFlag !== "--shadow" ||
    shadow !== "never"
  )
    return undefined;

  const hasTimeout = options[0] === "--timeout";
  const timeoutS = hasTimeout ? readTimeout(options[1]) : undefined;
  if (hasTimeout && timeoutS === undefined) return undefined;
  const [tagFlag, tag, separator, argv0, ...args] = hasTimeout ? options.slice(2) : options;
  if (
    tagFlag !== "--tag" ||
    tag === undefined ||
    separator !== "--" ||
    argv0 === undefined ||
    argv0 === ""
  )
    return undefined;
  return { ...base, tag, argv: [argv0, ...args], ...(timeoutS === undefined ? {} : { timeoutS }) };
}

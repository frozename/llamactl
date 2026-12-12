import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { execPath } from "node:process";

import type { LinuxHelperEntry } from "./types.js";

import { dependencyHelperSource } from "./dependency-helper-process.js";
import {
  type HelperFilesystem,
  pinHelperIdentity,
  validateHelperFile,
} from "./helper-entry-validation.js";
import {
  bunVirtualPrefix,
  type HelperKind,
  helperProtocol,
  helperToken,
} from "./helper-protocol.js";
import { isHelperDispatchInstalled } from "./helper-wiring.js";
import { workspaceHelperSource } from "./workspace-helper-process.js";

export interface HelperLauncher {
  argv(kind: HelperKind, action: string, args: readonly string[]): string[];
}

export interface HelperRuntime {
  readonly argv0: string | undefined;
  readonly execPath: string;
  readonly main: string;
  readonly helperPaths: Readonly<Record<HelperKind, string>>;
  readonly dispatchInstalled: () => boolean;
  readonly fs: HelperFilesystem;
}

function helperRuntime(): HelperRuntime {
  return {
    argv0: Bun.argv[0],
    execPath,
    main: Bun.main,
    helperPaths: { dependency: dependencyHelperSource, workspace: workspaceHelperSource },
    dispatchInstalled: isHelperDispatchInstalled,
    fs: { lstat: lstatSync, stat: statSync, realpath: realpathSync },
  };
}

function sourceLauncher(runtime: HelperRuntime): HelperLauncher {
  const error = new Error("compiled or bundled host: configure helperEntry");
  const { argv0, helperPaths, fs } = runtime;
  if (argv0 === undefined || !isAbsolute(argv0) || argv0.startsWith(bunVirtualPrefix)) throw error;
  const { dependency, workspace } = helperPaths;
  for (const path of [dependency, workspace]) {
    if (path.startsWith(bunVirtualPrefix)) throw error;
    try {
      fs.stat(path);
    } catch {
      throw error;
    }
  }
  const paths = { dependency, workspace };
  return {
    argv: (kind, action, args) => [
      "unshare",
      "--",
      argv0,
      "--no-env-file",
      paths[kind],
      action,
      ...args,
    ],
  };
}

function entryLauncher(
  entry: LinuxHelperEntry,
  serviceUid: number,
  runtime: HelperRuntime,
): HelperLauncher {
  const { executable, script } = entry;
  const { fs, execPath: runningExecutable, main } = runtime;
  const validatedExecutable = validateHelperFile(executable, "executable", serviceUid, fs);
  const validatedScript =
    script === undefined ? undefined : validateHelperFile(script, "script", serviceUid, fs);

  if (!runtime.dispatchInstalled())
    throw new Error("helperEntry requires runCellHelperIfRequested in the host entry");
  const compiled = main.startsWith(bunVirtualPrefix);
  if (executable !== runningExecutable || (compiled ? script !== undefined : script !== main))
    throw new Error("helperEntry does not match the running image");

  const checkExecutable = pinHelperIdentity(validatedExecutable, fs.stat);
  const checkScript =
    validatedScript === undefined ? undefined : pinHelperIdentity(validatedScript, fs.stat);
  const prefix =
    script === undefined
      ? [executable]
      : [executable, "--no-env-file", "--config=/dev/null", script];
  return {
    argv: (kind, action, args): string[] => {
      checkExecutable();
      checkScript?.();
      return ["unshare", "--", ...prefix, helperToken, helperProtocol, kind, action, ...args];
    },
  };
}

export function createHelperLauncher(
  entry: LinuxHelperEntry | undefined,
  serviceUid: number,
  runtime: HelperRuntime = helperRuntime(),
): HelperLauncher {
  return entry === undefined ? sourceLauncher(runtime) : entryLauncher(entry, serviceUid, runtime);
}

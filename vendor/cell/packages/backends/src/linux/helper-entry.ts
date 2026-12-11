import { exit } from "node:process";

import { dependencyExit, dependencyHelperMain } from "./dependency-helper.js";
import { helperProtocol, helperToken } from "./helper-protocol.js";
import {
  bindHelperDispatchCore,
  type HelperMains,
  markHelperDispatchInstalled,
} from "./helper-wiring.js";
import { linuxWorkspaceFilesystem } from "./workspace-fs.js";
import { workspaceHelperMain } from "./workspace-helper.js";
import { batchExit } from "./workspace-protocol.js";

async function dispatch(argv: readonly string[], mains: HelperMains): Promise<never> {
  let unavailable = 2;
  try {
    const kind = argv[4];
    if (kind !== "dependency" && kind !== "workspace") {
      console.error("unknown cell helper kind");
      exit(unavailable);
    }
    unavailable = kind === "dependency" ? dependencyExit.unavailable : batchExit.unavailable;
    if (argv[3] !== helperProtocol) {
      console.error("cell helper protocol mismatch");
      exit(unavailable);
    }
    await mains[kind](argv.slice(5));
  } catch {
    exit(unavailable);
  }
  exit(unavailable);
}

bindHelperDispatchCore(dispatch);

const mains: HelperMains = {
  dependency: (argv) => dependencyHelperMain(linuxWorkspaceFilesystem, { argv }),
  workspace: (argv) =>
    workspaceHelperMain(linuxWorkspaceFilesystem, undefined, undefined, { argv }),
};

/** Call first in the host entry. Returns false when argv is not a helper invocation. */
export async function runCellHelperIfRequested(argv?: readonly string[]): Promise<boolean> {
  markHelperDispatchInstalled();
  const args = argv ?? Bun.argv;
  if (args[2] !== helperToken) return false;
  return await dispatch(args, mains);
}

import { type DeferReason, formatDeferMarker, ReleaseRequestSchema } from "@cell/contract";
import {
  createClientDependencies,
  DeferError,
  runClient,
  type RunClientDependencies,
} from "@cell/sdk";
import { posix } from "node:path";

import {
  type LeaseObservation,
  leaseRecordArgs,
  observedControl,
  writeLeaseRecord,
} from "./sandbox-lease-record.js";
import { sandboxList, sandboxOffer } from "./sandbox-query.js";
import {
  configuredClient,
  disabledByFile,
  readSandboxNode,
  sandboxStateDir,
  stateFileSystem,
} from "./sandbox-state.js";

const help = `Usage:
  llamactl sandbox run [--lease-record <absolute>] --worktree <absolute> --cwd <relative-or-dot> --class <test|typecheck|lint|build>
    --local defer --shadow never [--timeout <seconds>] --tag <tag> -- <child argv...>
  llamactl sandbox offer
  llamactl sandbox list
  llamactl sandbox release <lease-id>
`;

const output = {
  writeStdout(text: string): void {
    process.stdout.write(text);
  },
  writeStderr(text: string): void {
    process.stderr.write(text);
  },
  onSigterm(handler: () => void): () => void {
    process.on("SIGTERM", handler);
    return () => {
      process.off("SIGTERM", handler);
    };
  },
};

function wrapperCommand(args: string[], npx: boolean): string[] {
  let child = args;
  while (child.length > 0) {
    const option = child[0] ?? "";
    if (npx && option === "--") return child.slice(1);
    if (npx && (option === "--package" || option === "-p")) {
      child = child.slice(2);
    } else if (
      (npx && (option === "--yes" || option === "-y" || option.startsWith("--package="))) ||
      (!npx && option === "--bun")
    ) {
      child = child.slice(1);
    } else {
      break;
    }
  }
  return child;
}

function projectBuild([command, ...args]: readonly [string, ...string[]]): DeferReason | undefined {
  const launcher = posix.basename(command);
  let child = launcher === "bun" && (args[0] === "x" || args[0] === "run") ? args.slice(1) : args;
  if (launcher === "npx" || launcher === "bunx" || (launcher === "bun" && args[0] === "x")) {
    child = wrapperCommand(child, launcher === "npx");
  }
  const wrapped = launcher === "bun" || launcher === "bunx" || launcher === "npx";
  const tool = wrapped ? posix.basename(child[0] ?? "") : launcher;
  if (tool !== "tsc" && tool !== "vue-tsc") {
    return undefined;
  }
  const toolArgs = wrapped ? child.slice(1) : args;
  const separator = toolArgs.indexOf("--");
  const options = separator < 0 ? toolArgs : toolArgs.slice(0, separator);
  return options.some((arg) => arg === "-b" || arg === "--build")
    ? "toolchain_unsupported"
    : undefined;
}

function dependencies(
  root: string,
  settings: ReturnType<typeof readSandboxNode>,
): RunClientDependencies {
  const { node, sshBinary, identityFile } = settings;
  return createClientDependencies({
    ...output,
    stateDir: root,
    fs: stateFileSystem,
    nodes: [node],
    identityFile,
    sshBinary,
    sshKeyscanBinary: posix.join(posix.dirname(sshBinary), "ssh-keyscan"),
  });
}

function lazyRunDependencies(seen?: LeaseObservation): RunClientDependencies {
  let ready: RunClientDependencies | undefined;
  function initialized(): RunClientDependencies {
    if (ready === undefined) {
      throw new Error("Sandbox dependencies have not been initialized");
    }
    return ready;
  }
  return {
    ...output,
    deferPolicy: projectBuild,
    disabled: process.env["PENUMBRA_REMOTE_HEAVY"] === "0",
    async readLocal(worktree: string): ReturnType<RunClientDependencies["readLocal"]> {
      const root = sandboxStateDir();
      if (await disabledByFile(root)) {
        throw new DeferError("disabled");
      }
      const settings = readSandboxNode(root);
      ready = dependencies(root, settings);
      const local = await ready.readLocal(worktree);
      if (seen !== undefined) {
        seen.node = settings.node;
        seen.client = local.client;
      }
      return local;
    },
    get control(): RunClientDependencies["control"] {
      const { control } = initialized();
      return seen === undefined ? control : observedControl(control, seen);
    },
    get connect(): RunClientDependencies["connect"] {
      return initialized().connect;
    },
    get nowEpochS(): RunClientDependencies["nowEpochS"] {
      return initialized().nowEpochS;
    },
    get sleep(): RunClientDependencies["sleep"] {
      return initialized().sleep;
    },
    get randomExecId(): RunClientDependencies["randomExecId"] {
      return initialized().randomExecId;
    },
  };
}

async function diagnostics(verb: string | undefined, args: string[]): Promise<number> {
  const release =
    verb === "release" && args.length === 1
      ? ReleaseRequestSchema.safeParse({ leaseId: args[0] }).data
      : undefined;
  const isQuery = args.length === 0 && (verb === "offer" || verb === "list");
  if (!isQuery && release === undefined) {
    return 64;
  }
  const root = sandboxStateDir();
  const client = configuredClient(root);
  const settings = readSandboxNode(root);
  try {
    if (release !== undefined) {
      await dependencies(root, settings).control.release(release);
    } else {
      const data =
        verb === "offer"
          ? await sandboxOffer(settings.node)
          : await sandboxList(settings.node, client);
      output.writeStdout(JSON.stringify(data) + "\n");
    }
    return 0;
  } catch (error) {
    if (!(error instanceof DeferError)) {
      throw error;
    }
    output.writeStderr(formatDeferMarker(error.reason) + "\n");
    return 75;
  }
}

async function run(args: string[]): Promise<number> {
  const options = leaseRecordArgs(args);
  if (options === undefined) {
    return 64;
  }
  const { path } = options;
  if (path === undefined) {
    return await runClient(["run", ...options.args], lazyRunDependencies());
  }
  const seen: LeaseObservation = {};
  const rc = await runClient(["run", ...options.args], lazyRunDependencies(seen));
  await writeLeaseRecord(path, seen);
  return rc;
}

export async function runSandbox(argv: string[]): Promise<number> {
  const [verb, ...args] = argv;
  if (args.length === 0 && (verb === "--help" || verb === "-h" || verb === "help")) {
    output.writeStdout(help);
    return 0;
  }
  if (verb === "run") {
    return await run(args);
  }
  return await diagnostics(verb, args);
}

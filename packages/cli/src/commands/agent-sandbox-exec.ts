// DEC-10 keeps lease state and recovery in the agent. Only argv supplies the
// forced-command identity, and the agent backend owns the container child's environment.
import type { relayDataPlane } from "@llamactl/remote/sandbox/relay-client";

import {
  defaultAgentDir,
  loadAgentConfig,
  otherCredentialHashes,
} from "@llamactl/core/config/agent-config";
import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { join } from "node:path";

import { writeSync } from "../safe-fs.js";

export const SANDBOX_EXEC_DISABLED = "disabled" as const;

export interface SandboxExecDeps {
  env: NodeJS.ProcessEnv;
  agentDir: string;
  stdin: () => ReadableStream<Uint8Array>;
  writeOut: (bytes: Uint8Array) => void;
  writeErr: (bytes: Uint8Array) => void;
  relay: typeof relayDataPlane;
}

function clientArg(args: string[]): string | undefined {
  const [flag, value] = args;
  if (args.length === 2 && flag === "--client") {
    return value;
  }
  if (args.length === 1 && flag?.startsWith("--client=")) {
    return flag.slice("--client=".length);
  }
  return undefined;
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function readSettings(
  agentDir: string,
): ReturnType<typeof resolveSandboxBlock>["settings"] | undefined {
  try {
    const config = loadAgentConfig(join(agentDir, "agent.yaml"));
    return resolveSandboxBlock(config.sandbox, otherCredentialHashes(config, config)).settings;
  } catch {
    return undefined;
  }
}

export async function runSandboxExec(
  args: string[],
  deps: Partial<SandboxExecDeps> = {},
): Promise<number> {
  const { CLIENT_ID_PATTERN, COMMAND_PATTERN, dataPlaneSocketPath, relayDataPlane, relayError } =
    await import("@llamactl/remote/sandbox/relay-client");
  const writeErr =
    deps.writeErr ??
    ((bytes): void => {
      writeAll(2, bytes);
    });
  function refuse(reason: Parameters<typeof relayError>[0]): number {
    const { line, exit } = relayError(reason);
    writeErr(new TextEncoder().encode(line));
    return exit;
  }

  const clientId = clientArg(args);
  if (clientId === undefined || !CLIENT_ID_PATTERN.test(clientId)) {
    return refuse("backend");
  }
  const env = deps.env ?? process.env;
  const settings = readSettings(deps.agentDir ?? defaultAgentDir(env));
  if (settings === undefined) {
    return refuse("backend");
  }
  if (!settings.enabled) {
    return refuse(SANDBOX_EXEC_DISABLED);
  }
  const originalCommand = env["SSH_ORIGINAL_COMMAND"];
  if (originalCommand === undefined || !COMMAND_PATTERN.test(originalCommand)) {
    return refuse("header");
  }
  if (!settings.clients.some(({ id }) => id === clientId)) {
    return refuse("lease");
  }
  return await (deps.relay ?? relayDataPlane)({
    socketPath: dataPlaneSocketPath(settings.cellRoot),
    clientId,
    originalCommand,
    stdin: deps.stdin?.() ?? Bun.stdin.stream(),
    writeOut:
      deps.writeOut ??
      ((bytes): void => {
        writeAll(1, bytes);
      }),
    writeErr,
  });
}

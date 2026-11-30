// Part of #335 — pins the `llamactl uninstall` CLI surface the end-to-end
// suite leaves open: argv refusals (unknown flag, stray positional, bare
// --force, help), node dispatch (remote mutation payload, remote failure
// reporting, in-process local dispatch) and how the structured report is
// rendered onto stdout/stderr together with its exit code. Everything is
// hermetic: a temp runtime under $TMPDIR, an injected kubeconfig seam and a
// fake NodeClient — no network, no subprocess, no ~/.llamactl.
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runUninstall } from "../src/commands/uninstall.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const REL = "Dispatch-Cli-GGUF/dispatch.gguf";
const OTHER_REL = "Dispatch-Cli-GGUF/other.gguf";
const REMOTE_NODE = "gpu1";
const REMOTE_ENDPOINT = "https://gpu1.lan:7843";
const USAGE_HEAD = "Usage: llamactl uninstall <rel> [--force]";

// Mirrors core's UninstallReport, the payload the tRPC `uninstall`
// procedure returns verbatim.
interface UninstallReportShape {
  rel: string;
  scope: string | null;
  force: boolean;
  actions: string[];
  code: number;
  error?: string;
}

interface UninstallInput {
  rel: string;
  force: boolean;
}

type UninstallReply = (
  input: UninstallInput,
) => UninstallReportShape | Promise<UninstallReportShape>;

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LOCAL_AI_PRESET_OVERRIDES_FILE",
  "LLAMACTL_CONFIG",
] as const;

let root = "";
let runtimeDir = "";
let modelsDir = "";
let savedEnv: Record<string, string | undefined> = {};

function catalogRow(scope: string, rel: string): string {
  return `dispatch-cli\tDispatch Cli\tcustom\tgeneral\t${scope}\t${rel}\tunsloth/Dispatch-Cli-GGUF\n`;
}

/** Prime the model file plus a custom-catalog row at the requested scope. */
function primeCatalog(scope: string): void {
  mkdirSync(join(modelsDir, "Dispatch-Cli-GGUF"), { recursive: true });
  writeFileSync(join(modelsDir, REL), "");
  writeFileSync(join(runtimeDir, "curated-models.tsv"), catalogRow(scope, REL));
}

/**
 * A remote-shaped kubeconfig: spread a fresh config and replace `clusters`
 * with a new array so the shared factory object is never mutated.
 */
function remoteConfig(): ReturnType<typeof configSchema.freshConfig> {
  const base = configSchema.freshConfig();
  return {
    ...base,
    clusters: base.clusters.map((cluster) => ({
      ...cluster,
      nodes: [...cluster.nodes, { name: REMOTE_NODE, endpoint: REMOTE_ENDPOINT }],
    })),
  };
}

function fakeNodeClient(onUninstall: UninstallReply): NodeClient {
  return {
    uninstall: {
      mutate: async (input: UninstallInput): Promise<UninstallReportShape> =>
        await onUninstall(input),
    },
  } as unknown as NodeClient;
}

/** Record every mutation and let the caller decide the reply. */
function recorder(reply: UninstallReportShape | UninstallReply): {
  calls: UninstallInput[];
  client: NodeClient;
} {
  const calls: UninstallInput[] = [];
  const client = fakeNodeClient((input) => {
    calls.push(input);
    return typeof reply === "function" ? reply(input) : reply;
  });
  return { calls, client };
}

function installRemoteSeam(reply: UninstallReportShape | UninstallReply): UninstallInput[] {
  const { calls, client } = recorder(reply);
  __setTestSeams({ config: remoteConfig(), nodeClient: client });
  setGlobals({ nodeName: REMOTE_NODE, contextName: null, configPath: null });
  return calls;
}

/** Local kubeconfig plus a node client that must never be reached. */
function installLocalSeam(): UninstallInput[] {
  const { calls, client } = recorder(() => {
    throw new Error("local dispatch must not open a node client");
  });
  __setTestSeams({ config: configSchema.freshConfig(), nodeClient: client });
  resetGlobals();
  return calls;
}

function report(overrides: Partial<UninstallReportShape> = {}): UninstallReportShape {
  return {
    rel: REL,
    scope: "candidate",
    force: false,
    actions: [],
    code: 0,
    ...overrides,
  };
}

function requireCall(calls: UninstallInput[]): UninstallInput {
  const call = calls[0];
  if (call === undefined) throw new Error("expected a remote uninstall call");
  return call;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-uninstall-dispatch-"));
  runtimeDir = join(root, "runtime");
  modelsDir = join(root, "models");
  mkdirSync(join(root, "dev-storage"), { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  primeCatalog("candidate");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["DEV_STORAGE"] = join(root, "dev-storage");
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["LLAMA_CPP_MODELS"] = modelsDir;
  process.env["LLAMA_CPP_MACHINE_PROFILE"] = "macbook-pro-48g";
  process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "off";
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(runtimeDir, "curated-models.tsv");
  process.env["LOCAL_AI_PRESET_OVERRIDES_FILE"] = join(runtimeDir, "preset-overrides.tsv");
  process.env["LLAMACTL_CONFIG"] = join(root, "config", "llamactl.yaml");
  resetGlobals();
});

afterEach(() => {
  __resetTestSeams();
  resetGlobals();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe("#335 uninstall argv refusals", () => {
  // Kills: accepting an unknown flag as the model rel, and writing the
  // refusal to stdout where operators piping the report would lose it.
  test("refuses an unknown flag before dispatching anywhere", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall(["--bogus"]));
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("Unknown flag: --bogus\n");
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: an option token after the positional being swallowed as rel.
  test("refuses an unknown flag that follows the positional", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runUninstall([REL, "--forse"]),
    );
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("Unknown flag: --forse\n");
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: a second positional silently overwriting the first, which would
  // delete the wrong model under --force.
  test("refuses a second positional", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runUninstall([REL, OTHER_REL]),
    );
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`Unexpected extra argument: ${OTHER_REL}\n`);
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: the extra-argument guard only firing before flags are parsed.
  test("refuses a stray positional after --force", async () => {
    const calls = installRemoteSeam(report({ force: true }));
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runUninstall([REL, "--force", OTHER_REL]),
    );
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`Unexpected extra argument: ${OTHER_REL}\n`);
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: the missing-rel usage block going to stderr with a zero exit.
  test("prints usage on stdout when no rel is given", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([]));
    expect(result).toBe(1);
    expect(stdout).toContain(USAGE_HEAD);
    expect(stderr).toBe("");
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: --force being accepted as the model rel itself.
  test("prints usage on stdout when only --force is given", async () => {
    const calls = installRemoteSeam(report({ force: true }));
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall(["--force"]));
    expect(result).toBe(1);
    expect(stdout).toContain(USAGE_HEAD);
    expect(stderr).toBe("");
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: help exiting 1 like a usage error, or duplicating on stderr.
  test("prints usage and exits 0 for -h and --help", async () => {
    const calls = installRemoteSeam(report());
    for (const flag of ["-h", "--help"]) {
      const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([flag]));
      expect(result).toBe(0);
      expect(stdout).toContain(USAGE_HEAD);
      expect(stderr).toBe("");
    }
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: help tokens suppressing the refusal for a stray positional.
  test("prints usage and exits 0 for help before an extra argument is reached", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL, "-h"]));
    expect(result).toBe(0);
    expect(stdout).toContain(USAGE_HEAD);
    expect(stderr).toBe("");
    expect(calls).toHaveLength(0);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });
});

describe("#335 uninstall node dispatch", () => {
  // Kills: the remote branch falling back to in-process core, which would
  // delete on the operator's own disk instead of the target node's.
  test("mutates the target node once with rel and force false", async () => {
    const calls = installRemoteSeam(
      report({ actions: ["Uninstalling " + REL + " (scope=candidate, force=0)"] }),
    );
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(0);
    expect(calls).toHaveLength(1);
    expect(requireCall(calls)).toEqual({ rel: REL, force: false });
    expect(stdout).toBe(`Uninstalling ${REL} (scope=candidate, force=0)\n`);
    expect(stderr).toBe("");
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: dropping force on the wire, so a remote non-candidate uninstall
  // silently refuses even though --force was passed.
  test("forwards --force as force true", async () => {
    const calls = installRemoteSeam(report({ force: true }));
    const { result } = await captureProcessStreams(() => runUninstall([REL, "--force"]));
    expect(result).toBe(0);
    expect(calls).toHaveLength(1);
    expect(requireCall(calls)).toEqual({ rel: REL, force: true });
  });

  // Kills: the short -f alias not reaching the remote payload.
  test("forwards -f as force true", async () => {
    const calls = installRemoteSeam(report({ force: true }));
    const { result } = await captureProcessStreams(() => runUninstall(["-f", REL]));
    expect(result).toBe(0);
    expect(calls).toHaveLength(1);
    expect(requireCall(calls)).toEqual({ rel: REL, force: true });
  });

  // Kills: swallowing a failed remote call as success, and losing the node
  // name that tells the operator which host was unreachable.
  test("names the node when the remote call fails", async () => {
    const calls = installRemoteSeam(() => {
      throw new Error("tls handshake failed");
    });
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(1);
    expect(calls).toHaveLength(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      `uninstall: remote call to '${REMOTE_NODE}' failed: tls handshake failed\n`,
    );
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: the local branch routing through a node client, which would
  // report an unreachable node for the in-process sentinel.
  test("runs core in process for the local node without a node client", async () => {
    const calls = installLocalSeam();
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(0);
    expect(calls).toHaveLength(0);
    expect(stdout).toContain(`Uninstalling ${REL} (scope=candidate, force=0)`);
    expect(stdout).toContain("  removed empty dir");
    expect(stdout).toContain(`  pruned custom catalog entries for ${REL}`);
    expect(stderr).toBe("");
    expect(existsSync(join(modelsDir, REL))).toBe(false);
    expect(existsSync(join(modelsDir, "Dispatch-Cli-GGUF"))).toBe(false);
    expect(existsSync(join(runtimeDir, "curated-models.tsv"))).toBe(false);
  });

  // Kills: the local non-candidate refusal being reported as a generic
  // dispatch failure, and the model being deleted anyway.
  test("keeps the core refusal and the file on a local non-candidate uninstall", async () => {
    primeCatalog("quality");
    const calls = installLocalSeam();
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(1);
    expect(calls).toHaveLength(0);
    expect(stdout).toBe("");
    expect(stderr).toBe(`Refusing to uninstall ${REL}: scope=quality (use --force to override)\n`);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });
});

describe("#335 uninstall report rendering", () => {
  // Kills: printing only the first action line, and printing to stderr.
  test("prints every action line to stdout in order and returns the report code", async () => {
    const actions = [
      `Uninstalling ${REL} (scope=candidate, force=1)`,
      `  removed ${join(modelsDir, REL)}`,
      `  pruned bench history rows for ${REL}`,
      `  pruned promotion overrides for ${REL}`,
    ];
    const calls = installRemoteSeam(report({ force: true, actions, code: 0 }));
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runUninstall([REL, "--force"]),
    );
    expect(result).toBe(0);
    expect(calls).toHaveLength(1);
    expect(stdout).toBe(`${actions.join("\n")}\n`);
    expect(stderr).toBe("");
  });

  // Kills: hardcoding exit 1 for a refused report, hiding the node's own
  // exit code, and rendering the refusal on stdout.
  test("renders report.error on stderr and returns the report's own code", async () => {
    const error = `Refusing to uninstall ${REL}: scope=quality (use --force to override)`;
    const calls = installRemoteSeam(report({ scope: "quality", code: 7, error }));
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(7);
    expect(calls).toHaveLength(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${error}\n`);
    expect(existsSync(join(modelsDir, REL))).toBe(true);
  });

  // Kills: treating an empty action list as an error report.
  test("prints nothing when a successful report carries no actions", async () => {
    const calls = installRemoteSeam(report());
    const { result, stdout, stderr } = await captureProcessStreams(() => runUninstall([REL]));
    expect(result).toBe(0);
    expect(calls).toHaveLength(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });
});

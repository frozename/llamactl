// #806 batch 147: adoption records are ownership evidence, so replacing one
// must install a fresh regular file rather than writing through the inode or
// symlink already at the record path.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { readServerPid, readServerState, tryAdoptExistingServer } from "../src/server.js";
import { workloadRuntimeDir } from "../src/workloadRuntime.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const KEY = { name: "atomic-run" };
const REL = "atomic-family/atomic-model.gguf";
const EXTRA = ["--alias", "atomic-alias"];

describe("server record atomic replacement", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let resolved: ResolvedEnv;

  beforeEach(() => {
    temp = makeTempRuntime();
    resolved = resolveEnv(envForTemp(temp));
  });

  afterEach(() => {
    temp.cleanup();
  });

  const recordPaths = (): { dir: string; pidPath: string; statePath: string } => {
    const dir = workloadRuntimeDir(resolved, KEY);
    return {
      dir,
      pidPath: join(dir, "llama-server.pid"),
      statePath: join(dir, "llama-server.state"),
    };
  };

  const adopt = async (): Promise<number | null> =>
    await tryAdoptExistingServer({
      resolved,
      key: KEY,
      endpointUrl: "http://127.0.0.1:8086",
      host: "127.0.0.1",
      port: 8086,
      rel: REL,
      extraArgs: EXTRA,
      binary: "/bin/llama-server",
      deps: {
        probeModelIds: () => Promise.resolve(["atomic-alias"]),
        findListenerPid: () => Promise.resolve(process.pid),
        readProcessCommand: () => null,
      },
    });

  test("adopt replaces llama-server.pid with a new inode", async () => {
    const { dir, pidPath } = recordPaths();
    mkdirSync(dir, { recursive: true });
    writeFileSync(pidPath, "1\n");
    const seededIno = statSync(pidPath).ino;

    const pid = await adopt();

    expect(pid).toBe(process.pid);
    expect(statSync(pidPath).ino).not.toBe(seededIno);
    expect(readServerPid(KEY, resolved)).toBe(process.pid);
  });

  test("adopt replaces llama-server.state with a new inode", async () => {
    const { dir, statePath } = recordPaths();
    mkdirSync(dir, { recursive: true });
    writeFileSync(statePath, "{}");
    const seededIno = statSync(statePath).ino;

    const pid = await adopt();

    expect(pid).toBe(process.pid);
    expect(statSync(statePath).ino).not.toBe(seededIno);
    expect(readServerState(KEY, resolved)?.pid).toBe(process.pid);
  });

  test("adopt replaces a symlink planted at llama-server.pid instead of following it", async () => {
    const { dir, pidPath } = recordPaths();
    mkdirSync(dir, { recursive: true });
    const victim = join(temp.devStorage, "victim-pid");
    writeFileSync(victim, "victim\n");
    symlinkSync(victim, pidPath);

    const pid = await adopt();

    expect(pid).toBe(process.pid);
    expect(readFileSync(victim, "utf8")).toBe("victim\n");
    expect(lstatSync(pidPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(pidPath, "utf8")).toBe(`${String(process.pid)}\n`);
  });

  test("adopt replaces a symlink planted at llama-server.state instead of following it", async () => {
    const { dir, statePath } = recordPaths();
    mkdirSync(dir, { recursive: true });
    const victim = join(temp.devStorage, "victim-state");
    writeFileSync(victim, "victim-state");
    symlinkSync(victim, statePath);

    const pid = await adopt();

    expect(pid).toBe(process.pid);
    expect(readFileSync(victim, "utf8")).toBe("victim-state");
    expect(lstatSync(statePath).isSymbolicLink()).toBe(false);
    expect(readServerState(KEY, resolved)?.rel).toBe(REL);
  });

  test("adopt leaves no temp files in the workload runtime dir", async () => {
    const { dir } = recordPaths();
    mkdirSync(dir, { recursive: true });

    const pid = await adopt();

    expect(pid).toBe(process.pid);
    expect(readdirSync(dir).sort()).toEqual(["llama-server.pid", "llama-server.state"]);
  });
});

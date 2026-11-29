// Issue frozename/llamactl#367 - bound the dispatch router's remote subscription backlog and event size
import { initTRPC } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";

import {
  __resetDispatchClientCacheForTests,
  buildDispatchRouter,
} from "../../src/dispatch/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { type ControllerClosedGuard, installControllerClosedGuard } from "../helpers.js";

const CAP = 64 * 1024;
const FRAME = 32 * 1024;
const PAD = 8 * 1024;
const N = 64;

type Mode = "park" | "paced" | "big";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function makeDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let guard: ControllerClosedGuard;
let server: ReturnType<typeof Bun.serve> | null = null;
let previousConfig: string | undefined;
let produced = 0;
let released = makeDeferred();
const tmpDirs: string[] = [];

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- tRPC BuiltRouter internals are unnameable; the fixture serves it through fetchRequestHandler.
function createFakeAgentRouter() {
  const t = initTRPC.create();
  return t.router({
    serverLogs: t.procedure.input(z.unknown()).subscription(async function* ({ input, signal }) {
      const mode = (input as { mode?: Mode }).mode;
      const onAbort = (): void => {
        released.resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (mode === "big") {
          yield { i: 0, pad: "x".repeat(48 * 1024) };
          yield { i: 1, pad: "" };
          return;
        }
        for (let i = 0; i < N; i++) {
          if (mode === "paced") await Bun.sleep(1);
          produced += 1;
          yield { i, pad: "x".repeat(PAD) };
        }
        if (mode === "park") {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else
              signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        released.resolve();
      }
    }),
  });
}

function writeKubeconfig(port: number): void {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-remote-subscription-backlog-"));
  tmpDirs.push(dir);
  const configPath = join(dir, "config");
  writeFileSync(
    configPath,
    stringify({
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "default",
      contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "remote1" }],
      clusters: [
        {
          name: "home",
          nodes: [
            { name: "local", endpoint: "inproc://local" },
            { name: "remote1", endpoint: `http://127.0.0.1:${String(port)}`, kind: "agent" },
          ],
        },
      ],
      users: [{ name: "me", token: `tok-${"x".repeat(24)}` }],
    }),
  );
  process.env["LLAMACTL_CONFIG"] = configPath;
}

beforeAll(() => {
  guard = installControllerClosedGuard();
});

afterAll(() => {
  guard.dispose();
});

beforeEach(() => {
  previousConfig = process.env["LLAMACTL_CONFIG"];
  __resetDispatchClientCacheForTests();
  produced = 0;
  released = makeDeferred();
  const router = createFakeAgentRouter();
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      fetchRequestHandler({
        req,
        endpoint: "/trpc",
        router,
        createContext: () => ({}),
      }),
  });
  writeKubeconfig(server.port ?? 0);
});

afterEach(async () => {
  await server?.stop(true);
  server = null;
  if (previousConfig === undefined) Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  else process.env["LLAMACTL_CONFIG"] = previousConfig;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  __resetDispatchClientCacheForTests();
});

interface ServerLogsCaller {
  serverLogs: (input: { workload: string; mode: Mode }) => Promise<AsyncIterable<unknown>>;
}

function buildRouter(): ReturnType<typeof buildDispatchRouter> {
  return buildDispatchRouter({
    fetchFactory: () => (input: string | URL | Request, init?: RequestInit) => fetch(input, init),
    nodeFromCtx: () => null,
    onUnresolvable: "error",
    localCallerFactory: () => {
      throw new Error("local path must not run");
    },
    streamLimits: { maxFrameBytes: FRAME, maxQueuedBytes: CAP },
  });
}

async function openStream(
  mode: Mode,
): Promise<{ iterable: AsyncIterable<unknown>; it: AsyncIterator<unknown> }> {
  const router = buildRouter();
  const caller = router.createCaller({ node: null }) as unknown as ServerLogsCaller;
  const iterable = await caller.serverLogs({ workload: "w", mode });
  return { iterable, it: iterable[Symbol.asyncIterator]() };
}

function matchesOverflow(err: unknown, re: RegExp): boolean {
  const e = err as {
    code?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
  } | null;
  if (e === null) return false;
  const coded = e.code === "stream-overflow" || e.cause?.code === "stream-overflow";
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  return coded && (re.test(text(e.message)) || re.test(text(e.cause?.message)));
}

async function drainBounded(
  it: AsyncIterator<unknown>,
  maxIterations: number,
): Promise<{ drained: number; err: unknown }> {
  let drained = 0;
  let err: unknown;
  for (let step = 0; step < maxIterations; step++) {
    const r = await Promise.race([
      it.next().then(
        (v) => ({ v }),
        (e: unknown) => ({ e }),
      ),
      Bun.sleep(500).then(() => ({ timeout: true as const })),
    ]);
    if ("timeout" in r) break;
    if ("e" in r) {
      err = r.e;
      break;
    }
    if (r.v.done) break;
    drained += 1;
  }
  return { drained, err };
}

describe("dispatch router remote subscription backlog", () => {
  test("a stalled consumer past the backlog cap releases the remote producer and ends typed (#367)", async () => {
    const { it } = await openStream("park");
    try {
      await it.next();
      const outcome = await Promise.race([
        released.promise.then(() => "released"),
        Bun.sleep(3000).then(() => "timeout"),
      ]);
      expect(outcome).toBe("released");

      const drain = await drainBounded(it, N + 1);
      const err = drain.err;
      expect(err).toBeDefined();
      expect(matchesOverflow(err, /65536-byte cap/)).toBe(true);
      expect(1 + drain.drained).toBeLessThanOrEqual(Math.ceil(CAP / PAD) + 2);
      expect(1 + drain.drained).toBeLessThan(N);
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);

  test("a consumer that keeps up streams past the cap without overflow", async () => {
    const { iterable, it } = await openStream("paced");
    try {
      const indices: number[] = [];
      for await (const event of iterable) {
        indices.push((event as { i: number }).i);
      }
      expect(indices).toEqual(Array.from({ length: N }, (_, i) => i));
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);

  test("one event above maxFrameBytes ends the stream typed (#367)", async () => {
    const { it } = await openStream("big");
    try {
      const drain = await drainBounded(it, 4);
      const err = drain.err;
      expect(err).toBeDefined();
      expect(matchesOverflow(err, /32768-byte frame cap/)).toBe(true);
      expect(drain.drained).toBe(0);
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);
});

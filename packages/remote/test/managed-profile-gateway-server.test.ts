import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ManagedProfileDemandBinding,
  ManagedProfileDemandOwner,
  ManagedProfileDemandState,
} from "../src/proxy/managed-profile-demand-gateway.js";
import type { ResidencyApplyProfileResult } from "../src/residency/apply-profile.js";

import {
  createHandoffGuardedOwner,
  createHandoffsClear,
  createManagedProfileGatewayServer,
  type FleetProfileSeats,
  type GatewayFetch,
  isHandoffTargetClear,
  managedProfileGatewayConfigFromEnv,
  type ManagedProfileGatewayServe,
  type ManagedProfileGatewayServerDeps,
  type ManagedProfileGatewayServerHandle,
} from "../src/proxy/managed-profile-gateway-server.js";
import { mkdtempSync, writeFileSync } from "../src/safe-fs.js";

const alpha: ManagedProfileDemandBinding = {
  alias: "alias-a",
  ownerNodeId: "owner-a",
  profile: "profile-a",
  workload: "workload-a",
};
const beta: ManagedProfileDemandBinding = {
  alias: "alias-b",
  ownerNodeId: "owner-b",
  profile: "profile-b",
  workload: "workload-b",
};
const seats: FleetProfileSeats = {
  "owner-a": { "profile-a": "seat-a" },
  "owner-b": { "profile-b": "seat-b" },
};

const tempDirs: string[] = [];

function selectedState(binding: ManagedProfileDemandBinding): ManagedProfileDemandState {
  return {
    ownerNodeId: binding.ownerNodeId,
    ledger: "available",
    profile: { kind: "selected", profile: binding.profile },
    claims: [{ workload: binding.workload, state: "resident" }],
    leases: [{ workload: binding.workload, phase: "open" }],
  };
}

function applyResult(
  overrides: Partial<ResidencyApplyProfileResult> = {},
): ResidencyApplyProfileResult {
  return {
    ok: true,
    outcome: "stops-and-starts-ran",
    dryRun: false,
    node: "owner-a",
    from: null,
    to: "profile-a",
    steps: [],
    deferred: [],
    ...overrides,
  };
}

function stubOwner(
  calls: string[],
  state: ManagedProfileDemandState | undefined,
): ManagedProfileDemandOwner {
  return {
    readState: (): Promise<ManagedProfileDemandState | undefined> => Promise.resolve(state),
    apply: (to: string, from?: string): Promise<ResidencyApplyProfileResult> => {
      calls.push(`apply:${to}:${from ?? ""}`);
      return Promise.resolve(applyResult());
    },
    hasServingModel: (alias: string): Promise<boolean> => {
      calls.push(`listed:${alias}`);
      return Promise.resolve(true);
    },
    chat: (req: Request): Promise<Response> => {
      calls.push("chat");
      return Promise.resolve(new Response(req.url));
    },
  };
}

interface FakeServer {
  timeouts: { url: string; seconds: number }[];
  timeout(request: Request, seconds: number): void;
}
function fakeServer(): FakeServer {
  const timeouts: { url: string; seconds: number }[] = [];
  return {
    timeouts,
    timeout(request: Request, seconds: number): void {
      timeouts.push({ url: request.url, seconds });
    },
  };
}

interface ServeRecord {
  options: Parameters<ManagedProfileGatewayServe>[0];
  stops: number;
}
function stubServe(records: ServeRecord[]): ManagedProfileGatewayServe {
  return (options): ManagedProfileGatewayServerHandle => {
    const record: ServeRecord = { options, stops: 0 };
    records.push(record);
    return {
      stop: (): void => {
        record.stops += 1;
      },
    };
  };
}

function chatRequest(model: string, query = ""): Request {
  return new Request("http://127.0.0.1:7947/v1/chat/completions" + query, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
  });
}

function stubBindingsReadFile(): (path: string) => Promise<string> {
  return (): Promise<string> => Promise.resolve(JSON.stringify([alpha, beta]));
}

describe("FLEET_PROFILE_* env validation", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    FLEET_PROFILE_BINDINGS: "bindings.json",
    FLEET_PROFILE_CONFIG: "config.yaml",
  };

  test("rejects a non-integer, out-of-range or reserved port", () => {
    for (const port of ["abc", "80", "70000", "7944", "7947.5"]) {
      expect(
        managedProfileGatewayConfigFromEnv(
          { ...baseEnv, FLEET_PROFILE_PORT: port },
          stubBindingsReadFile(),
        ),
      ).rejects.toThrow("InvalidFleetProfilePort");
    }
  });

  test("defaults the port to 7947 and accepts 1024..65535", async () => {
    const defaulted = await managedProfileGatewayConfigFromEnv(baseEnv, stubBindingsReadFile());
    expect(defaulted.port).toBe(7947);
    for (const port of ["1024", "65535", "8080"]) {
      const cfg = await managedProfileGatewayConfigFromEnv(
        { ...baseEnv, FLEET_PROFILE_PORT: port },
        stubBindingsReadFile(),
      );
      expect(cfg.port).toBe(Number(port));
    }
  });

  test("requires FLEET_PROFILE_BINDINGS", () => {
    expect(
      managedProfileGatewayConfigFromEnv({ FLEET_PROFILE_CONFIG: "c" }, stubBindingsReadFile()),
    ).rejects.toThrow("MissingFleetProfileBindings");
    expect(
      managedProfileGatewayConfigFromEnv(
        { ...baseEnv, FLEET_PROFILE_BINDINGS: "" },
        stubBindingsReadFile(),
      ),
    ).rejects.toThrow("MissingFleetProfileBindings");
  });

  test("requires FLEET_PROFILE_CONFIG (no bundled local default)", () => {
    expect(
      managedProfileGatewayConfigFromEnv({ FLEET_PROFILE_BINDINGS: "b" }, stubBindingsReadFile()),
    ).rejects.toThrow("MissingFleetProfileConfig");
  });

  test("requires FLEET_PROFILE_SHADOW_SNAPSHOT to be absolute when set", async () => {
    expect(
      managedProfileGatewayConfigFromEnv(
        { ...baseEnv, FLEET_PROFILE_SHADOW_SNAPSHOT: "relative/snapshot.json" },
        stubBindingsReadFile(),
      ),
    ).rejects.toThrow("InvalidFleetProfileShadowSnapshot");
    const cfg = await managedProfileGatewayConfigFromEnv(
      { ...baseEnv, FLEET_PROFILE_SHADOW_SNAPSHOT: "/tmp/snapshot.json" },
      stubBindingsReadFile(),
    );
    expect(cfg.shadowSnapshotPath).toBe("/tmp/snapshot.json");
  });

  test("maps the optional state, seats and relay-file vars", async () => {
    const cfg = await managedProfileGatewayConfigFromEnv(
      {
        ...baseEnv,
        FLEET_PROFILE_PENUMBRA_STATE: "/tmp/state",
        FLEET_PROFILE_SEATS: "/tmp/seats.json",
        LLAMACTL_INCLUDED_RELAY_FILE: "/tmp/relay.json",
      },
      stubBindingsReadFile(),
    );
    expect(cfg.penumbraStatePath).toBe("/tmp/state");
    expect(cfg.seatsPath).toBe("/tmp/seats.json");
    expect(cfg.includedRelayFile).toBe("/tmp/relay.json");
    expect(cfg.bindings).toEqual([alpha, beta]);
    expect(cfg.configPath).toBe("config.yaml");
  });
});

describe("seats file", () => {
  test("a missing seats map blocks every handoff (fail-closed default)", async () => {
    const fetches: unknown[] = [];
    const clear = createHandoffsClear({
      getSeats: (): FleetProfileSeats => ({}),
      stateDir: "/tmp/unused",
      fetchImpl: (...args: unknown[]): Response => {
        fetches.push(args);
        return new Response(null, { status: 500 });
      },
      readFile: (): Promise<string> => Promise.resolve("1"),
    });
    expect(await clear("owner-a", "profile-a")).toBe(false);
    expect(fetches).toHaveLength(0);
  });

  test("a profile not in the seats map blocks the handoff", async () => {
    const clear = createHandoffsClear({
      getSeats: (): FleetProfileSeats => seats,
      stateDir: "/tmp/unused",
      fetchImpl: (): Response => new Response(null, { status: 500 }),
      readFile: (): Promise<string> => Promise.resolve("1"),
    });
    expect(await clear("owner-a", "profile-unknown")).toBe(false);
    expect(await clear("owner-unknown", "profile-a")).toBe(false);
  });

  test("a valid seats map reaches the daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mpg-seats-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "port"), "8123\n", "utf8");
    writeFileSync(join(dir, "token"), "tok", "utf8");
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const clear = createHandoffsClear({
      getSeats: (): FleetProfileSeats => seats,
      stateDir: dir,
      fetchImpl: (input: string | URL | Request, init?: RequestInit): Response => {
        seen.push({ url: input instanceof Request ? input.url : String(input), init });
        return Response.json({ handoffs: [] });
      },
      readFile: async (path: string): Promise<string> => await Bun.file(path).text(),
    });
    expect(await clear("owner-a", "profile-a")).toBe(true);
    expect(seen).toHaveLength(1);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.origin).toBe("http://127.0.0.1:8123");
    expect(url.pathname).toBe("/handoffs");
    expect(url.searchParams.get("status")).toBe("approved,redirected,dispatched");
    expect(new Headers(seen[0]?.init?.headers).get("authorization")).toBe("Bearer tok");
    expect(seen[0]?.init?.redirect).toBe("error");
  });

  test("the server tolerates a missing seats file at start", async () => {
    const server = createManagedProfileGatewayServer(
      {
        port: 7947,
        bindings: [alpha],
        configPath: "config.yaml",
        seatsPath: join(tmpdir(), "definitely-missing-seats-file.json"),
      },
      { serve: stubServe([]), ownerFor: (): ManagedProfileDemandOwner => stubOwner([], undefined) },
    );
    await server.start();
    await server.stop();
  });
});

describe("handoffsClear", () => {
  function clearFor(options: {
    stateDir?: string;
    fetchImpl: GatewayFetch;
    files?: Record<string, string>;
  }): (owner: string, from: string) => Promise<boolean> {
    const files = options.files ?? { port: "8123", token: "tok" };
    return createHandoffsClear({
      getSeats: (): FleetProfileSeats => seats,
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      fetchImpl: options.fetchImpl,
      readFile: (path: string): Promise<string> => {
        const name = path.endsWith("/port") ? "port" : "token";
        const contents = files[name];
        if (contents === undefined) throw new Error("missing " + path);
        return Promise.resolve(contents);
      },
    });
  }

  test("returns false with no state dir", async () => {
    const clear = clearFor({ fetchImpl: (): Response => new Response(null, { status: 500 }) });
    expect(await clear("owner-a", "profile-a")).toBe(false);
  });

  test("returns false on a bad port file", async () => {
    for (const port of ["abc", "0", "70000", "1.5", ""]) {
      const clear = clearFor({
        stateDir: "/tmp/state",
        fetchImpl: (): Response => new Response(null, { status: 500 }),
        files: { port, token: "tok" },
      });
      expect(await clear("owner-a", "profile-a")).toBe(false);
    }
  });

  test("returns false on an empty token", async () => {
    const clear = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response => new Response(null, { status: 500 }),
      files: { port: "8123", token: "  \n" },
    });
    expect(await clear("owner-a", "profile-a")).toBe(false);
  });

  test("returns false and cancels the body on a non-ok response", async () => {
    let cancelled = false;
    const clear = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response =>
        new Response(
          new ReadableStream({
            cancel: (): void => {
              cancelled = true;
            },
          }),
          { status: 500 },
        ),
    });
    expect(await clear("owner-a", "profile-a")).toBe(false);
    expect(cancelled).toBe(true);
  });

  test("returns false when the body exceeds the 8 MiB cap", async () => {
    const oversized = new ReadableStream({
      start(controller): void {
        controller.enqueue(new Uint8Array(9 * 1024 * 1024).fill(120));
        controller.close();
      },
    });
    const clear = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response => new Response(oversized),
    });
    expect(await clear("owner-a", "profile-a")).toBe(false);
  });

  test("returns true when no active handoff targets the seat", async () => {
    const clear = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response => Response.json({ handoffs: [] }),
    });
    expect(await clear("owner-a", "profile-a")).toBe(true);
    const otherSeat = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response =>
        Response.json({ handoffs: [{ handoff_id: "h1", to_agent: "seat-b", status: "approved" }] }),
    });
    expect(await otherSeat("owner-a", "profile-a")).toBe(true);
  });

  test("returns false when an active handoff targets the seat", async () => {
    const clear = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response =>
        Response.json({ handoffs: [{ handoff_id: "h1", to_agent: "seat-a", status: "approved" }] }),
    });
    expect(await clear("owner-a", "profile-a")).toBe(false);
  });

  test("returns false when the daemon call throws or the payload is malformed", async () => {
    const throwing = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Promise<Response> => Promise.reject(new Error("down")),
    });
    expect(await throwing("owner-a", "profile-a")).toBe(false);
    const malformed = clearFor({
      stateDir: "/tmp/state",
      fetchImpl: (): Response => new Response("{not json"),
    });
    expect(await malformed("owner-a", "profile-a")).toBe(false);
  });
});

describe("isHandoffTargetClear", () => {
  test("blocks on active rows only, and throws on a malformed payload", () => {
    expect(isHandoffTargetClear({ handoffs: [] }, "seat-a")).toBe(true);
    expect(
      isHandoffTargetClear({ handoffs: [{ to_agent: "seat-a", status: "completed" }] }, "seat-a"),
    ).toBe(true);
    expect(
      isHandoffTargetClear({ handoffs: [{ to_agent: "seat-a", status: "dispatched" }] }, "seat-a"),
    ).toBe(false);
    expect(() => isHandoffTargetClear({ nope: true }, "seat-a")).toThrow();
  });
});

describe("handoff-guarded owner", () => {
  test("refuses a guarded migrate-away with the NodeBusy shape", async () => {
    const calls: string[] = [];
    const client = stubOwner(calls, undefined);
    const owner = createHandoffGuardedOwner(
      client,
      "owner-a",
      (): Promise<boolean> => Promise.resolve(false),
    );
    const result = await owner.apply("profile-b", "profile-a");
    expect(result).toEqual({
      ok: false,
      dryRun: false,
      outcome: "busy",
      node: "owner-a",
      from: "profile-a",
      to: "profile-b",
      steps: [],
      deferred: [],
      refusal: {
        reason: "NodeBusy",
        detail: "incumbent handoff drain has not settled",
        retryAfterMs: 2000,
      },
    });
    expect(calls).toEqual([]);
  });

  test("delegates when the drain is clear, from is unset, or from equals to", async () => {
    const calls: string[] = [];
    const client = stubOwner(calls, undefined);
    const checked: string[] = [];
    const owner = createHandoffGuardedOwner(client, "owner-a", (o, f): Promise<boolean> => {
      checked.push(`${o}:${f}`);
      return Promise.resolve(true);
    });
    await owner.apply("profile-b", "profile-a");
    await owner.apply("profile-a");
    await owner.apply("profile-a", "profile-a");
    expect(checked).toEqual(["owner-a:profile-a"]);
    expect(calls).toEqual([
      "apply:profile-b:profile-a",
      "apply:profile-a:",
      "apply:profile-a:profile-a",
    ]);
  });
});

describe("gateway server fetch order", () => {
  function makeServer(
    deps: Partial<ManagedProfileGatewayServerDeps> = {},
    cfgOverrides: Partial<Parameters<typeof createManagedProfileGatewayServer>[0]> = {},
  ): {
    server: ReturnType<typeof createManagedProfileGatewayServer>;
    records: ServeRecord[];
    lines: string[];
  } {
    const records: ServeRecord[] = [];
    const lines: string[] = [];
    const server = createManagedProfileGatewayServer(
      {
        port: 7947,
        bindings: [alpha, beta],
        configPath: "config.yaml",
        ...cfgOverrides,
      },
      {
        serve: stubServe(records),
        ownerFor: (): ManagedProfileDemandOwner => stubOwner([], undefined),
        logLine: (line: string): void => {
          lines.push(line);
        },
        ...deps,
      },
    );
    return { server, records, lines };
  }

  test("/health reports ok and the binding count without auth", async () => {
    const { server } = makeServer();
    const response = await server.fetchLoopback(
      new Request("http://127.0.0.1:7947/health"),
      fakeServer(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", bindings: 2 });
  });

  test("/health reports stopping with 503 and other paths get gateway_stopping", async () => {
    const { server } = makeServer();
    await server.start();
    await server.stop();
    const health = await server.fetchLoopback(
      new Request("http://127.0.0.1:7947/health"),
      fakeServer(),
    );
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ status: "stopping", bindings: 2 });
    const other = await server.fetchLoopback(chatRequest("alias-a"), fakeServer());
    expect(other.status).toBe(503);
    expect(await other.json()).toEqual({ error: { code: "gateway_stopping" } });
  });

  test("/included is routed to the relay with a 105 s timeout", async () => {
    const seen: { url: string }[] = [];
    const { server } = makeServer({
      relayIncludedImpl: (request: Request, url: URL): Promise<Response> => {
        seen.push({ url: url.pathname });
        return Promise.resolve(new Response("relayed " + request.method));
      },
    });
    const served = fakeServer();
    const response = await server.fetchLoopback(
      new Request("http://127.0.0.1:7947/included/v1/models"),
      served,
    );
    expect(await response.text()).toBe("relayed GET");
    expect(seen).toEqual([{ url: "/included/v1/models" }]);
    expect(served.timeouts).toEqual([
      { url: "http://127.0.0.1:7947/included/v1/models", seconds: 105 },
    ]);
  });

  test("a non-/v1 path is a 404 with no body", async () => {
    const { server } = makeServer();
    const served = fakeServer();
    const response = await server.fetchLoopback(new Request("http://127.0.0.1:7947/other"), served);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(served.timeouts).toEqual([]);
  });

  test("/v1 chat is routed through the gateway to the owner", async () => {
    const calls: string[] = [];
    const { server } = makeServer({
      ownerFor: (ownerNodeId: string): ManagedProfileDemandOwner =>
        stubOwner(calls, selectedState(ownerNodeId === "owner-a" ? alpha : beta)),
    });
    const served = fakeServer();
    const response = await server.fetchLoopback(chatRequest("alias-a"), served);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/v1/chat/completions");
    expect(calls).toEqual(["listed:alias-a", "chat"]);
    expect(served.timeouts).toEqual([
      { url: "http://127.0.0.1:7947/v1/chat/completions", seconds: 960 },
    ]);
  });

  test("an upstream failure collapses to a 502", async () => {
    const { server } = makeServer({
      fetchImpl: (): Promise<Response> => Promise.reject(new Error("unreachable")),
    });
    const response = await server.fetchLoopback(chatRequest("alias-unknown"), fakeServer());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { code: "gateway_upstream_unavailable" } });
  });

  test("the fallback keeps the path and query against the private base", async () => {
    const seen: { url: string; method: string }[] = [];
    const { server } = makeServer({
      fetchImpl: (input: string | URL | Request, init?: RequestInit): Response => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        seen.push({ url: url.href, method: (init?.method ?? "POST").toUpperCase() });
        return new Response("private", { status: 202 });
      },
    });
    const response = await server.fetchLoopback(
      chatRequest("alias-unknown", "?foo=bar&baz=1"),
      fakeServer(),
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("private");
    expect(seen).toEqual([
      { url: "http://127.0.0.1:17951/v1/chat/completions?foo=bar&baz=1", method: "POST" },
    ]);
  });

  test("a custom fallback base is honored", async () => {
    const seen: string[] = [];
    const { server } = makeServer(
      {
        fetchImpl: (input: string | URL | Request): Response => {
          seen.push(input instanceof Request ? input.url : String(input));
          return new Response(null, { status: 202 });
        },
      },
      { fallbackBaseUrl: "http://127.0.0.1:29551" },
    );
    await server.fetchLoopback(new Request("http://127.0.0.1:7947/v1/models"), fakeServer());
    expect(seen).toEqual(["http://127.0.0.1:29551/v1/models"]);
  });

  test("start logs one ready line and serves on loopback", async () => {
    const { server, records, lines } = makeServer();
    await server.start();
    expect(records).toHaveLength(1);
    const options = records[0]?.options;
    expect(options?.hostname).toBe("127.0.0.1");
    expect(options?.port).toBe(7947);
    expect(options?.maxRequestBodySize).toBe(4 * 1024 * 1024);
    expect(options?.idleTimeout).toBe(60);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      event: "profile_gateway_ready",
      port: 7947,
      profiles: [
        { alias: "alias-a", ownerNodeId: "owner-a", profile: "profile-a" },
        { alias: "alias-b", ownerNodeId: "owner-b", profile: "profile-b" },
      ],
    });
    await server.stop();
    expect(records[0]?.stops).toBe(1);
  });

  test("stop clears the signal handlers and is idempotent", async () => {
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const { server, records } = makeServer();
    await server.start();
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);
    await server.stop();
    await server.stop();
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    expect(records[0]?.stops).toBe(1);
  });

  test("a shadow snapshot path enables the capture writer and a final flush", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mpg-shadow-"));
    tempDirs.push(dir);
    const snapshotPath = join(dir, "shadow.json");
    const shadowServer = createManagedProfileGatewayServer(
      {
        port: 7947,
        bindings: [alpha],
        configPath: "config.yaml",
        shadowSnapshotPath: snapshotPath,
      },
      {
        serve: stubServe([]),
        ownerFor: (): ManagedProfileDemandOwner => stubOwner([], undefined),
        logLine: (): undefined => undefined,
      },
    );
    await shadowServer.start();
    await shadowServer.stop();
    const written = JSON.parse(await Bun.file(snapshotPath).text()) as { formatVersion: number };
    expect(written.formatVersion).toBe(1);
  });

  test("the configured relay file is passed through to the environment", () => {
    const previous = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
    const { server } = makeServer({}, { includedRelayFile: "/tmp/relay-settings.json" });
    expect(process.env["LLAMACTL_INCLUDED_RELAY_FILE"]).toBe("/tmp/relay-settings.json");
    expect(server).toBeDefined();
    if (previous === undefined) delete process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
    else process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = previous;
  });
});

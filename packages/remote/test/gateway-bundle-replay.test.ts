/**
 * Report-only replay of the loopback gateway contract (#1663).
 *
 * Every fixture under fixtures/gateway-bundle/ is replayed against a
 * composition built from in-repo libraries, all on loopback:
 *
 *   test client
 *     └─ managed-profile gateway server (createManagedProfileGatewayServer)
 *          ├─ /health      answered by the gateway itself
 *          ├─ /included/*  relayIncluded ─→ fake included upstream
 *          └─ /v1/*        demand overlay (one resident-only binding, stub owner)
 *                            └─ fallback ─→ agent (startAgentServer, noAuth)
 *                                             └─ fake engine (ModelHost state)
 *
 * The suite prints a difference table and writes it to differences.md and
 * differences.json in a fresh temp directory. A difference never fails it;
 * only a malformed or unsanitised fixture, or a composition that cannot
 * start, does. No inference runs: the engine and the upstream are canned.
 */
import { openaiProxy } from "@llamactl/core";
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type {
  ManagedProfileDemandBinding,
  ManagedProfileDemandOwner,
} from "../src/proxy/managed-profile-demand-gateway.js";

import { createManagedProfileGatewayServer } from "../src/proxy/managed-profile-gateway-server.js";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { startAgentServer } from "../src/server/serve.js";

const FIXTURE_DIR = join(import.meta.dir, "fixtures", "gateway-bundle");
const SERVED_MODEL = "synthetic-served-model";
const MAPPED_BINDING: ManagedProfileDemandBinding = {
  alias: "synthetic-mapped-model",
  ownerNodeId: "synthetic-owner",
  profile: "synthetic-profile",
  workload: "synthetic-mapped-workload",
  activationMode: "resident-only",
};
const REQUEST_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- fixtures

const fault = z.enum(["fallback-refused", "included-unconfigured"]);
type Fault = z.infer<typeof fault>;

const fields = z.record(z.string().min(1), z.unknown());
const fixtureSchema = z.strictObject({
  schemaVersion: z.literal(1),
  description: z.string().min(1),
  fault: fault.optional(),
  request: z
    .strictObject({
      method: z.enum(["GET", "POST"]),
      path: z.string().startsWith("/"),
      credential: z.literal("included-client").optional(),
      headers: z.record(z.string().regex(/^[a-z0-9-]+$/), z.string()).optional(),
      json: z.unknown().optional(),
      text: z.string().optional(),
    })
    .refine((request) => request.json === undefined || request.text === undefined, {
      message: "a request carries json or text, not both",
    }),
  response: z.strictObject({
    status: z.int().min(100).max(599),
    headers: z.record(z.string().regex(/^[a-z0-9-]+$/), z.string()).optional(),
    absentHeaders: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
    body: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("empty") }),
      z.strictObject({ kind: z.literal("text"), text: z.string() }),
      z.strictObject({ kind: z.literal("json"), fields }),
      z.strictObject({ kind: z.literal("sse"), fields, last: z.string() }),
    ]),
  }),
});
type Fixture = z.infer<typeof fixtureSchema>;

// <method>-<path slug>--<case>.json, the slug being the path without its
// query, leading slash removed and "/" replaced by "-".
const FIXTURE_NAME = /^(get|post)-([a-z0-9]+(?:-[a-z0-9]+)*)--([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

interface LoadedFixture {
  name: string;
  raw: string;
  fixture: Fixture;
}

function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort();
}

function loadFixtures(): LoadedFixture[] {
  return fixtureFiles().map((file) => {
    const raw = readFileSync(join(FIXTURE_DIR, file), "utf8");
    return {
      name: file.slice(0, -".json".length),
      raw,
      fixture: fixtureSchema.parse(JSON.parse(raw)),
    };
  });
}

function routeSlug(fixture: Fixture): string {
  const pathname = new URL(fixture.request.path, "http://fixture.invalid").pathname;
  return `${fixture.request.method.toLowerCase()}-${pathname.slice(1).replaceAll("/", "-")}`;
}

// Shapes that must never appear in a committed fixture: hosts, ports and
// URLs, local paths, contact details and credential-like strings.
const FORBIDDEN: { rule: string; pattern: RegExp }[] = [
  { rule: "url", pattern: /[a-z][a-z0-9+.-]*:\/\//i },
  { rule: "ipv4", pattern: /\b\d{1,3}(?:\.\d{1,3}){3}\b/ },
  { rule: "ipv6", pattern: /\[[0-9a-f]*:[0-9a-f]*:[0-9a-f:]*\]|(?:^|[^\w:])::1\b/i },
  { rule: "hostname", pattern: /\blocalhost\b|\.local\b|\.lan\b|\.internal\b/i },
  { rule: "host-port", pattern: /[a-z0-9]:\d{2,5}\b/i },
  {
    rule: "local-path",
    pattern: /(?:^|[\s"'(=])(?:~\/|\/(?:Users|Volumes|home|private|var|tmp|etc|opt)\/)/,
  },
  { rule: "email", pattern: /[\w.+-]+@[\w-]+\.[a-z]{2,}/i },
  { rule: "bearer", pattern: /\bbearer\s+\S/i },
  { rule: "token-prefix", pattern: /\b(?:ll_agt_|ll_sbx_|sk-|ghp_|xox[abprs]-)/ },
  { rule: "long-hex", pattern: /\b[0-9a-f]{32,}\b/i },
  { rule: "uuid", pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
];
const IDENTIFIER_KEYS = new Set(["model", "resource", "alias", "group"]);
const SYNTHETIC_ID = /^synthetic-[a-z0-9-]+$/;

function unsyntheticIdentifiers(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value))
    return value.flatMap((item, i) => unsyntheticIdentifiers(item, [...path, String(i)]));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) =>
      unsyntheticIdentifiers(item, [...path, ...key.split(".")]),
    );
  }
  const last = path.at(-1) ?? "";
  const listedModelId = path.length >= 3 && path.at(-3) === "data" && last === "id";
  if ((IDENTIFIER_KEYS.has(last) || listedModelId) && typeof value === "string") {
    return isPlaceholder(value) || SYNTHETIC_ID.test(value) ? [] : [path.join(".")];
  }
  return [];
}

// ---------------------------------------------------------------- matching

const PLACEHOLDERS: Record<string, (value: unknown) => boolean> = {
  "<string>": (value) => typeof value === "string",
  "<number>": (value) => typeof value === "number",
  "<boolean>": (value) => typeof value === "boolean",
  "<array>": (value) => Array.isArray(value),
  "<object>": (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  "<present>": (value) => value !== undefined,
  "<absent>": (value) => value === undefined,
};

function isPlaceholder(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(PLACEHOLDERS, value);
}

function matches(expected: unknown, actual: unknown): boolean {
  if (isPlaceholder(expected)) return PLACEHOLDERS[expected]?.(actual) === true;
  return Bun.deepEquals(expected, actual, true);
}

function lookup(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
    } else if (typeof current === "object" && current !== null && Object.hasOwn(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function show(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

interface Difference {
  fixture: string;
  check: string;
  expected: string;
  actual: string;
}

interface Observed {
  status: number;
  headers: Headers;
  body: string;
}

function compareHeaders(name: string, fixture: Fixture, observed: Observed): Difference[] {
  const differences: Difference[] = [];
  for (const [header, expected] of Object.entries(fixture.response.headers ?? {})) {
    const raw = observed.headers.get(header) ?? undefined;
    const actual =
      header === "content-type" && !expected.includes(";")
        ? raw?.split(";")[0]?.trim().toLowerCase()
        : raw;
    if (!matches(expected, actual))
      differences.push({
        fixture: name,
        check: `header ${header}`,
        expected,
        actual: show(actual),
      });
  }
  for (const header of fixture.response.absentHeaders ?? []) {
    const actual = observed.headers.get(header);
    if (actual !== null)
      differences.push({ fixture: name, check: `header ${header}`, expected: "(absent)", actual });
  }
  return differences;
}

function compareFields(
  name: string,
  check: string,
  expected: Record<string, unknown>,
  actual: unknown,
): Difference[] {
  return Object.entries(expected).flatMap(([path, value]) => {
    const found = lookup(actual, path);
    return matches(value, found)
      ? []
      : [{ fixture: name, check: `${check} ${path}`, expected: show(value), actual: show(found) }];
  });
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function sseData(body: string): string[] {
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
}

function bodyDifference(name: string, expected: string, actual: string): Difference {
  return { fixture: name, check: "body", expected, actual: show(actual) };
}

function compareEvents(
  name: string,
  expected: { fields: Record<string, unknown>; last: string },
  body: string,
): Difference[] {
  const events = sseData(body);
  if (events.length === 0) return [bodyDifference(name, "(event stream)", body)];
  const last = events.at(-1);
  const differences: Difference[] =
    last === expected.last
      ? []
      : [{ fixture: name, check: "sse last data", expected: expected.last, actual: show(last) }];
  for (const [i, event] of events.slice(0, -1).entries()) {
    const parsed = parseJson(event);
    differences.push(
      ...(parsed.ok
        ? compareFields(name, `sse event ${String(i)}`, expected.fields, parsed.value)
        : [bodyDifference(name, "(json event)", event)]),
    );
  }
  return differences;
}

function compareBody(name: string, fixture: Fixture, observed: Observed): Difference[] {
  const expected = fixture.response.body;
  switch (expected.kind) {
    case "empty":
      return observed.body === "" ? [] : [bodyDifference(name, "(empty)", observed.body)];
    case "text":
      return matches(expected.text, observed.body)
        ? []
        : [bodyDifference(name, expected.text, observed.body)];
    case "json": {
      const parsed = parseJson(observed.body);
      return parsed.ok
        ? compareFields(name, "json", expected.fields, parsed.value)
        : [bodyDifference(name, "(json)", observed.body)];
    }
    case "sse":
      return compareEvents(name, expected, observed.body);
  }
}

function compare(name: string, fixture: Fixture, observed: Observed): Difference[] {
  const status: Difference[] =
    observed.status === fixture.response.status
      ? []
      : [
          {
            fixture: name,
            check: "status",
            expected: String(fixture.response.status),
            actual: String(observed.status),
          },
        ];
  return [
    ...status,
    ...compareHeaders(name, fixture, observed),
    ...compareBody(name, fixture, observed),
  ];
}

// ------------------------------------------------------------- composition

const HERMETIC_ENV_KEYS = [
  "DEV_STORAGE",
  "HF_HOME",
  "HUGGINGFACE_HUB_CACHE",
  "LLAMACTL_CONFIG",
  "LLAMACTL_INCLUDED_RELAY_FILE",
  "LLAMACTL_NODE_NAME",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_TEST_PROFILE",
  "LLAMACTL_UNIFIED_PROXY",
  "LLAMA_CPP_BIN",
  "LLAMA_CPP_CACHE",
  "LLAMA_CPP_HOST",
  "LLAMA_CPP_LOGS",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_PORT",
  "LLAMA_CPP_ROOT",
  "LOCAL_AI_RUNTIME_DIR",
  "OLLAMA_MODELS",
] as const;

function fakeEngine(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/v1/models") {
        return Response.json({ object: "list", data: [{ id: SERVED_MODEL, object: "model" }] });
      }
      if (req.method !== "POST" || path !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      const body = (await req.json()) as { model?: unknown; stream?: unknown };
      const model = typeof body.model === "string" ? body.model : SERVED_MODEL;
      const base = { id: "chatcmpl-synthetic", created: 0, model };
      if (body.stream !== true) {
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "synthetic reply" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        `data: ${JSON.stringify({
          ...base,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      return new Response(
        chunk({ role: "assistant", content: "synthetic reply" }, null) +
          chunk({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
}

function fakeIncludedUpstream(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req: Request): Response {
      if (req.method !== "GET" || new URL(req.url).pathname !== "/included/v1/capacity") {
        return new Response(null, { status: 404 });
      }
      return Response.json(
        {
          schemaVersion: 1,
          validUntil: Date.now() + 30_000,
          resources: [
            {
              resource: "synthetic-pool",
              protocol: "responses",
              group: "synthetic-group",
              availability: "available",
              maxConcurrency: 1,
              freeSlots: 1,
              eligibleForBackgroundWork: false,
            },
          ],
        },
        // The relay must drop everything but its allowlist.
        { headers: { "set-cookie": "synthetic=dropped" } },
      );
    },
  });
}

// The mapped alias's owner reports that no profile is selected, so a
// resident-only binding refuses without ever reaching an engine.
const unselectedOwner: ManagedProfileDemandOwner = {
  readState: () =>
    Promise.resolve({
      ownerNodeId: MAPPED_BINDING.ownerNodeId,
      ledger: "available",
      profile: { kind: "unselected" },
      claims: [],
      leases: [],
    }),
  apply: () => Promise.reject(new Error("a resident-only binding never applies a profile")),
  hasServingModel: () => Promise.resolve(false),
  chat: () => Promise.reject(new Error("a resident-only refusal never reaches chat")),
};

interface Composition {
  origin: string;
  credential: string;
  faults: Set<Fault>;
}

async function closedLoopbackOrigin(): Promise<string> {
  const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const origin = `http://127.0.0.1:${String(holder.port)}`;
  await holder.stop(true);
  return origin;
}

async function withComposition<T>(run: (composition: Composition) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-gateway-replay-state-"));
  const savedEnv = new Map(HERMETIC_ENV_KEYS.map((key) => [key, process.env[key]]));
  const cleanups: (() => Promise<void> | void)[] = [];
  try {
    for (const key of HERMETIC_ENV_KEYS) Reflect.deleteProperty(process.env, key);
    const devStorage = join(dir, "dev-storage");
    const runtimeDir = join(devStorage, "ai-models", "local-ai");
    process.env["LLAMACTL_TEST_PROFILE"] = devStorage;
    process.env["DEV_STORAGE"] = devStorage;
    process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
    process.env["LLAMACTL_CONFIG"] = join(dir, "config");
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    // A guaranteed-closed default port: only the ModelHost route serves.
    process.env["LLAMA_CPP_PORT"] = new URL(await closedLoopbackOrigin()).port;
    openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
    cleanups.push(() => {
      openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
    });

    const engine = fakeEngine();
    cleanups.push(() => engine.stop(true));
    const workload = join(runtimeDir, "workloads", "synthetic-workload");
    mkdirSync(workload, { recursive: true });
    writeFileSync(join(workload, "modelhost.pid"), `${String(process.pid)}\n`);
    writeFileSync(
      join(workload, "modelhost.state"),
      JSON.stringify({
        kind: "ModelHost",
        engine: "llamacpp",
        pid: process.pid,
        host: "127.0.0.1",
        port: engine.port,
        modelAliases: [SERVED_MODEL],
        startedAt: new Date().toISOString(),
      }),
    );

    const agent = startAgentServer({
      bindHost: "127.0.0.1",
      port: 0,
      tokenHash: generateToken().hash,
      noAuth: true,
      advertiseMdns: false,
    });
    cleanups.push(() => agent.stop());

    const upstream = fakeIncludedUpstream();
    cleanups.push(() => upstream.stop(true));
    const client = generateToken();
    const relayDir = join(dir, "relay");
    mkdirSync(relayDir, { mode: 0o700 });
    const tokenFile = join(relayDir, "upstream-token");
    writeFileSync(tokenFile, generateToken().token, { mode: 0o600 });
    const relayFile = join(relayDir, "relay.json");
    writeFileSync(
      relayFile,
      JSON.stringify({
        schemaVersion: 1,
        port: upstream.port,
        clients: [{ tokenHash: client.hash, tokenFile }],
      }),
      { mode: 0o600 },
    );

    const faults = new Set<Fault>();
    const refusedOrigin = await closedLoopbackOrigin();
    let listener: ReturnType<typeof Bun.serve> | undefined;
    const gateway = createManagedProfileGatewayServer(
      {
        port: 0,
        bindings: [MAPPED_BINDING],
        configPath: join(dir, "config"),
        fallbackBaseUrl: agent.url,
        includedRelayFile: relayFile,
      },
      {
        serve: (options) => {
          listener = Bun.serve(options);
          return listener;
        },
        ownerFor: () => unselectedOwner,
        // The fallback hop is the gateway's only fetchImpl use with no
        // seats configured; the fault re-targets it at a closed port.
        fetchImpl: (input, init) => {
          if (!faults.has("fallback-refused")) return fetch(input, init);
          const url = new URL(input instanceof Request ? input.url : input);
          return fetch(new URL(url.pathname + url.search, refusedOrigin), init);
        },
        logLine: () => undefined,
        errorLine: () => undefined,
      },
    );
    await gateway.start();
    cleanups.push(() => gateway.stop());
    if (listener === undefined) throw new Error("gateway did not bind");
    return await run({
      origin: `http://127.0.0.1:${String(listener.port)}`,
      credential: client.token,
      faults,
    });
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // Keep tearing down the rest of the composition.
      }
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function replay(composition: Composition, fixture: Fixture): Promise<Observed> {
  const headers = new Headers(fixture.request.headers);
  if (fixture.request.credential === "included-client") {
    headers.set("authorization", `Bearer ${composition.credential}`);
  }
  const body =
    fixture.request.json === undefined
      ? fixture.request.text
      : JSON.stringify(fixture.request.json);
  const relayFile = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
  if (fixture.fault === "fallback-refused") composition.faults.add(fixture.fault);
  if (fixture.fault === "included-unconfigured")
    Reflect.deleteProperty(process.env, "LLAMACTL_INCLUDED_RELAY_FILE");
  try {
    const res = await fetch(composition.origin + fixture.request.path, {
      method: fixture.request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, headers: res.headers, body: await res.text() };
  } finally {
    composition.faults.clear();
    if (relayFile !== undefined) process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = relayFile;
  }
}

// ------------------------------------------------------------------ report

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function renderReport(names: string[], differences: Difference[]): string {
  const differing = new Set(differences.map((row) => row.fixture));
  const lines = [
    "# Loopback gateway contract replay",
    "",
    "Composition: managed-profile gateway server, demand overlay with one resident-only",
    "binding, agent in no-auth mode with a fake engine, included relay with a fake upstream.",
    "",
    `Fixtures: ${String(names.length)}, matching: ${String(names.length - differing.size)}, ` +
      `with differences: ${String(differing.size)}.`,
    "",
    "| Fixture | Check | Expected | Actual |",
    "| ------- | ----- | -------- | ------ |",
    ...differences.map(
      (row) =>
        `| ${cell(row.fixture)} | ${cell(row.check)} | ${cell(row.expected)} | ${cell(row.actual)} |`,
    ),
  ];
  if (differences.length === 0) lines.push("| (none) | | | |");
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------------- tests

describe("gateway contract replay harness", () => {
  test("reports a difference as a row instead of failing", () => {
    const fixture = fixtureSchema.parse({
      schemaVersion: 1,
      description: "harness self-check",
      request: { method: "GET", path: "/v1/models" },
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        absentHeaders: ["set-cookie"],
        body: {
          kind: "json",
          fields: { object: "list", data: "<array>", "data.0.id": "<absent>" },
        },
      },
    });
    const observed: Observed = {
      status: 503,
      headers: new Headers({ "content-type": "text/plain; charset=utf-8", "set-cookie": "a=b" }),
      body: JSON.stringify({ object: "list", data: [{ id: "synthetic-served-model" }] }),
    };
    expect(compare("self-check", fixture, observed).map((row) => row.check)).toEqual([
      "status",
      "header content-type",
      "header set-cookie",
      "json data.0.id",
    ]);
    expect(compare("self-check", fixture, { ...observed, status: 200 })).toHaveLength(3);
  });

  test("sanitisation rules catch host, path and credential shapes", () => {
    const samples = [
      "http://example.invalid/v1",
      "192.0.2.1",
      "[2001:db8::1]",
      "localhost",
      "gateway-host:8080",
      '"/tmp/example/model.gguf"',
      "~/example",
      "user@example.invalid",
      "Bearer synthetic",
      "ll_agt_synthetic",
      "0123456789abcdef0123456789abcdef",
      "00000000-0000-0000-0000-000000000000",
    ];
    for (const sample of samples) {
      expect(FORBIDDEN.filter(({ pattern }) => pattern.test(sample))).not.toHaveLength(0);
    }
    expect(
      unsyntheticIdentifiers({
        request: { json: { model: "vendor-model-7b" } },
        response: { body: { fields: { "data.0.id": "vendor-model-7b", model: "<string>" } } },
      }),
    ).toEqual(["request.json.model", "response.body.fields.data.0.id"]);
  });
});

describe("loopback gateway contract fixtures", () => {
  test("follow the schema and the naming scheme", () => {
    const files = fixtureFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).toMatch(FIXTURE_NAME);
      const raw = JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as unknown;
      const parsed = fixtureSchema.safeParse(raw);
      expect(parsed.error?.message).toBeUndefined();
      if (parsed.success) expect(file.startsWith(`${routeSlug(parsed.data)}--`)).toBe(true);
    }
  });

  test("cover each in-scope route with a success and an error envelope", () => {
    const routes = new Map<string, Set<"success" | "error">>();
    for (const { fixture } of loadFixtures()) {
      const kinds = routes.get(routeSlug(fixture)) ?? new Set();
      kinds.add(fixture.response.status < 400 ? "success" : "error");
      routes.set(routeSlug(fixture), kinds);
    }
    expect([...(routes.get("get-health") ?? [])]).toContain("success");
    for (const route of ["get-v1-models", "post-v1-chat-completions", "get-included-v1-capacity"]) {
      expect([...(routes.get(route) ?? [])].sort()).toEqual(["error", "success"]);
    }
  });

  test("carry synthetic values only", () => {
    const findings: string[] = [];
    for (const { name, raw, fixture } of loadFixtures()) {
      for (const { rule, pattern } of FORBIDDEN) {
        if (pattern.test(raw)) findings.push(`${name}: ${rule}`);
      }
      for (const path of unsyntheticIdentifiers(fixture)) findings.push(`${name}: ${path}`);
    }
    expect(findings).toEqual([]);
  });
});

describe("loopback gateway contract replay (report-only)", () => {
  test(
    "replays every fixture and reports differences without failing on them",
    async () => {
      const fixtures = loadFixtures();
      const replayed: string[] = [];
      const differences = await withComposition(async (composition) => {
        const rows: Difference[] = [];
        for (const { name, fixture } of fixtures) {
          try {
            rows.push(...compare(name, fixture, await replay(composition, fixture)));
          } catch (error) {
            rows.push({
              fixture: name,
              check: "request",
              expected: "a response",
              actual: show(error instanceof Error ? error.message : String(error)),
            });
          }
          replayed.push(name);
        }
        return rows;
      });

      const names = fixtures.map(({ name }) => name);
      const report = renderReport(names, differences);
      const out = mkdtempSync(join(tmpdir(), "llamactl-gateway-replay-"));
      writeFileSync(join(out, "differences.md"), report);
      writeFileSync(
        join(out, "differences.json"),
        JSON.stringify({ fixtures: names, differences }, null, 2) + "\n",
      );
      process.stdout.write(`\n${report}\nReport written to ${out}\n`);

      // Harness invariants only: differences are reported, never asserted.
      expect(replayed).toEqual(names);
    },
    { timeout: 60_000 },
  );
});

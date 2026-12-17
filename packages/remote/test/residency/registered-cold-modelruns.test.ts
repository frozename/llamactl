import { routingCatalog } from "@llamactl/core";
import { writeModelHostState } from "@llamactl/core/engines/state";
import { findTcpListenerPid } from "@llamactl/core/probe";
import { getResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { listLocalRoutes } from "@llamactl/core/workloadRuntime";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";

import type { RunningAgent, StartAgentOptions } from "../../src/server/serve.js";

import { __setSharedUnifiedProxyForTests, createProxy } from "../../src/proxy/create-proxy.js";
import { peerColdBodyDigest } from "../../src/residency/peer-cold.js";
import { openLocalAdmissionRuntime } from "../../src/residency/process-generation.js";
import { managedAdmissionStorePath } from "../../src/residency/target-admission-policy.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import { hashToken } from "../../src/server/auth.js";
import {
  type ManagedAgentDependencies,
  startManagedAgentServer,
} from "../../src/server/start-managed-agent.js";
import { generateSelfSignedCert } from "../../src/server/tls.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { parseNodeRun, saveNodeRun } from "../../src/workload/noderun-store.js";
import { reconcileOnce } from "../../src/workload/reconciler.js";
import {
  loadWorkloadByName,
  parseWorkload,
  saveWorkload,
  workloadPath,
} from "../../src/workload/store.js";
import { killQuiet, waitFor } from "../fixtures/engine-survival-helpers.js";

const NODE = "registered-owner";
const REL = "fixture.gguf";
const TOKEN = "registered-cold-fixture-token";
const verifiedCapacity: ManagedAgentDependencies = {
  nowMs: () => 100_000,
  onCapacityAudit: () => undefined,
  readCapacity: () => ({
    source: "linux-procfs",
    observedAtMs: 100_000,
    physicalBytes: 64 * 1024 ** 3,
    availableBytes: 48 * 1024 ** 3,
    scope: { kind: "host-physical" },
    pressure: "normal",
    swapUsedBytes: 0,
  }),
};

async function fixtureEngine(
  dir: string,
): Promise<{ port: number; binary: string; starts: string; chats: string }> {
  const held = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 204 }),
  });
  const port = held.port;
  await held.stop(true);
  if (port === undefined) throw new Error("expected an ephemeral fixture engine port");
  const starts = join(dir, "engine-starts");
  const chats = join(dir, "engine-chats");
  const program = `
    import { appendFileSync, existsSync } from "node:fs";
    appendFileSync(${JSON.stringify(starts)}, "start\\n");
    let streaming = false;
    let cancelled = false;
    const listen = () => Bun.serve({hostname:"127.0.0.1", port:${String(port)},
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/slots") {
          appendFileSync(${JSON.stringify(join(dir, "cancel-slot-probes"))}, "probe\\n");
          if (cancelled && existsSync(${JSON.stringify(join(dir, "release-cancelled-slot"))})) streaming = false;
          return Response.json([{ id: 0, is_processing: streaming }]);
        }
        if (path === "/v1/completions") return Response.json({fixture:"managed-owner"});
        if (!path.startsWith("/v1/chat/completions")) return new Response("ok");
        const body = await req.text();
        appendFileSync(${JSON.stringify(chats)}, JSON.stringify({path, body}) + "\\n");
        if (path.endsWith("/input_tokens")) {
          const content = JSON.parse(body).messages[0].content;
          if (content === "unavailable") return new Response("missing", {status:404});
          if (content === "policy changed") {
            const release = ${JSON.stringify(join(dir, "release-chat-count"))};
            const deadline = Date.now() + 3000;
            while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(25);
            if (!existsSync(release)) return new Response("expired", {status:504});
          }
          return Response.json({object:"response.input_tokens",input_tokens:content === "over" ? 128 : 4});
        }
        const generated = JSON.parse(body);
        if (generated.messages[0].content === "cancel-stream") {
          streaming = true;
          cancelled = false;
          let timer;
          const cancel = () => {
            if (cancelled || !streaming) return;
            cancelled = true;
            clearTimeout(timer);
            appendFileSync(${JSON.stringify(join(dir, "engine-stream-cancelled"))}, "cancelled");
          };
          req.signal.addEventListener("abort", cancel, { once: true });
          return new Response(new ReadableStream({
            start(output) {
              output.enqueue(new TextEncoder().encode("data: fixture cancel chunk\\n\\n"));
              timer = setTimeout(() => {
                streaming = false;
                output.close();
              }, 8000);
            },
            cancel,
          }), {headers: { "content-type": "text/event-stream" }});
        }
        if (generated.tools) {
          const finished = generated.messages.some((message) => message.role === "tool");
          const message = finished
            ? {role: "assistant", content: "fixture tool result"}
            : {role: "assistant", content: null, reasoning_content: "fixture reasoning", tool_calls:[{
                id:"call_fixture", type:"function", function:{name:"search_fixture",arguments:"{}"},
              }]};
          if (generated.stream === true) {
            const chunk = JSON.stringify({choices:[{delta:message}],usage:{prompt_tokens:4}});
            return new Response("data: " + chunk + "\\n\\ndata: [DONE]\\n\\n", {
              headers: {"content-type": "text/event-stream"},
            });
          }
          return Response.json({choices:[{message}],usage:{prompt_tokens:4}});
        }
        return Response.json({fixture:"chat",usage:{prompt_tokens:4}});
      }});
    let listener = listen();
    process.on("SIGUSR2", async () => {
      if (listener === null) listener = listen();
      else { await listener.stop(true); listener = null; }
    });
    process.on("SIGTERM", () => { listener?.stop(true); process.exit(0); });
    setTimeout(() => process.exit(0), 30000);
  `;
  const binary = join(dir, "fixture-llama-server");
  writeFileSync(
    binary,
    `#!/bin/bash\nexec -a "$0" ${JSON.stringify(process.execPath)} -e ${JSON.stringify(program.replaceAll("\n", " "))} -- "$@"\n`,
    { mode: 0o755 },
  );
  return { port, binary, starts, chats };
}

function savePolicy(dir: string, memoryGiB: number): void {
  saveNodeRun(
    parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${NODE} }
spec: { node: ${NODE}, budget: { memoryGiB: ${String(memoryGiB)} } }
`),
    dir,
  );
}

function fixtureWorkloads(dir: string, engine: Awaited<ReturnType<typeof fixtureEngine>>): void {
  savePolicy(dir, 24);
  for (const [name, artifact] of [
    ["enabled", REL],
    ["unlisted", "unlisted.gguf"],
  ] as const) {
    saveWorkload(
      parseWorkload(`
apiVersion: llamactl/v1
kind: ModelRun
metadata: { name: ${name} }
spec:
  node: local
  target: { kind: rel, value: ${artifact} }
  binary: ${JSON.stringify(engine.binary)}
  endpoint: { host: 127.0.0.1, port: ${String(engine.port)} }
  resources: { expectedMemoryGiB: 4 }
  extraArgs: ["--ctx-size", "256", "--parallel", "2"]
`),
      dir,
    );
  }
}

function fixtureEnv(dir: string, port: number): Record<string, string> {
  return {
    DEV_STORAGE: dir,
    LOCAL_AI_RUNTIME_DIR: join(dir, "runtime"),
    LLAMACTL_WORKLOADS_DIR: join(dir, "workloads"),
    LLAMACTL_CONFIG: join(dir, "kubeconfig.yaml"),
    LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
    LLAMA_CPP_MODELS: join(dir, "models"),
    LLAMA_CPP_HOST: "127.0.0.1",
    LLAMA_CPP_PORT: String(port),
    LLAMA_CPP_CACHE: join(dir, "cache"),
    LLAMA_CPP_LOGS: join(dir, "logs"),
    LLAMA_CPP_USE_TUNED_ARGS: "false",
  };
}

function fixtureOptions(
  port: number,
  cert: { certPath: string; keyPath: string },
  sha256: string,
  maxArtifactBytes: number,
): StartAgentOptions {
  return {
    tokenHash: hashToken(TOKEN),
    tls: { certPath: cert.certPath, keyPath: cert.keyPath },
    advertiseMdns: false,
    declaredModels: true,
    executionAdmission: [
      {
        name: "device",
        foregroundPorts: [port],
        backgroundPorts: [port === 65535 ? port - 1 : port + 1],
        foregroundConcurrency: 1,
        maxQueued: 4,
        maxQueuedBytes: 4096,
        maxPerPrincipal: 4,
        maxQueueWaitMs: 2000,
        starvationBoundMs: 2000,
        maxContextTokens: 128,
        maxCompletionTokens: 8,
      },
    ],
    managedColdModelRuns: [{ workload: "enabled", sha256, maxArtifactBytes }],
  };
}

async function assertMismatchedCountedChatRoutes(
  enginePort: number,
  chat: (content: string) => Promise<Response>,
): Promise<void> {
  const mismatchedPort = enginePort === 65535 ? enginePort - 1 : enginePort + 1;
  for (const mismatch of [{ port: mismatchedPort }, { pid: 1 }, { workload: "different" }]) {
    __setSharedUnifiedProxyForTests(
      createProxy({
        catalog: () =>
          routingCatalog.buildRouteCatalog({
            routes: listLocalRoutes().map((route) => ({ ...route, ...mismatch })),
            now: Date.now(),
          }),
        peers: [],
      }),
    );
    try {
      expect((await chat("ranked deployment changed")).status).toBe(503);
    } finally {
      __setSharedUnifiedProxyForTests(null);
    }
  }
}

test
  .skipIf(process.platform !== "darwin" && process.platform !== "linux")
  .each(["0", "1"] as const)(
  "a locally opted-in ModelRun counts the exact body before cold and subsequent warm chat (unified=%s)",
  async (unified) => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-counted-cold-chat-"));
    const engine = await fixtureEngine(dir);
    const env = {
      ...fixtureEnv(dir, engine.port),
      LLAMACTL_UNIFIED_PROXY: unified,
      LLAMA_CPP_SERVER_ALIAS: "fixture-default",
      LLAMA_CPP_DEFAULT_MODEL: "unlisted.gguf",
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    let running: RunningAgent | undefined;
    try {
      const bytes = Buffer.alloc(48 * 1024, 42);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const modelDir = join(dir, "models");
      const workloadsDir = join(dir, "workloads");
      mkdirSync(modelDir);
      writeFileSync(join(modelDir, REL), bytes);
      fixtureWorkloads(workloadsDir, engine);
      const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
      const binary = readFileSync(engine.binary);
      const chatInputTokens = {
        binarySha256: createHash("sha256").update(binary).digest("hex"),
        maxBinaryBytes: binary.length,
      };
      const boot = (binarySha256?: string): Promise<RunningAgent> =>
        startManagedAgentServer(
          {
            ...fixtureOptions(engine.port, cert, sha256, bytes.length),
            managedColdModelRuns: [
              {
                workload: "enabled",
                sha256,
                maxArtifactBytes: bytes.length,
                ...(binarySha256 === undefined
                  ? {}
                  : { chatInputTokens: { ...chatInputTokens, binarySha256 } }),
              },
            ],
          },
          NODE,
          verifiedCapacity,
        );
      const chat = (
        content: string,
        completionTokens = 3,
        extra: Record<string, unknown> = {},
      ): Promise<Response> => {
        if (running === undefined) throw new Error("expected running fixture owner");
        return fetch(`${running.url}/v1/chat/completions`, {
          method: "POST",
          tls: { ca: cert.certPem },
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: REL,
            messages: [{ role: "user", content }],
            max_completion_tokens: completionTokens,
            ...extra,
          }),
        });
      };
      running = await boot();
      expect((await chat("opt-in absent")).status).toBe(unified === "1" ? 503 : 400);
      expect(existsSync(engine.starts)).toBe(false);
      await running.stop();
      running = await boot("0".repeat(64));
      expect((await chat("binary unverified")).status).toBe(unified === "1" ? 503 : 400);
      expect(existsSync(engine.starts)).toBe(false);
      await running.stop();
      running = await boot(chatInputTokens.binarySha256);
      expect(
        (
          await chat("tool opt-in absent", 3, {
            tools: [
              { type: "function", function: { name: "fixture", parameters: { type: "object" } } },
            ],
          })
        ).status,
      ).toBe(400);
      expect((await chat("no launch", 9)).status).toBe(400);
      expect(existsSync(engine.starts)).toBe(false);

      for (const content of ["first cold turn", "next warm turn"]) {
        const response = await chat(content);
        const body = await response.text();
        expect({ status: response.status, body }).toMatchObject({ status: 200 });
        expect(JSON.parse(body)).toEqual({ fixture: "chat", usage: { prompt_tokens: 4 } });
      }
      expect((await chat("over")).status).toBe(400);
      expect((await chat("unavailable")).status).toBe(400);
      if (unified === "1") await assertMismatchedCountedChatRoutes(engine.port, chat);
      const inFlight = chat("policy changed");
      await waitFor(
        () => readFileSync(engine.chats, "utf8").includes("policy changed"),
        "the engine to enter its count handler",
        2000,
      );
      expect(getResidencyLeaseRegistry()?.snapshot("enabled").active).toHaveLength(1);
      savePolicy(workloadsDir, 25);
      writeFileSync(join(dir, "release-chat-count"), "");
      expect((await inFlight).status).toBe(503);
      expect(getResidencyLeaseRegistry()?.snapshot("enabled").active).toHaveLength(0);
      savePolicy(workloadsDir, 24);
      expect((await chat("policy restored")).status).toBe(200);
      const sent = readFileSync(engine.chats, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line));
      const pair = (content: string): object[] => {
        const body = JSON.stringify({
          model: REL,
          messages: [{ role: "user", content }],
          max_tokens: 3,
        });
        return ["/v1/chat/completions/input_tokens", "/v1/chat/completions"].map((path) => ({
          path,
          body,
        }));
      };
      expect(sent).toEqual([
        ...pair("first cold turn"),
        ...pair("next warm turn"),
        pair("over")[0],
        pair("unavailable")[0],
        pair("policy changed")[0],
        ...pair("policy restored"),
      ]);
      expect(readFileSync(engine.starts, "utf8")).toBe("start\n");
    } finally {
      await running?.stop();
      if (unified === "1") __setSharedUnifiedProxyForTests(null);
      const pid = await findTcpListenerPid("127.0.0.1", engine.port);
      if (existsSync(engine.starts) && pid !== null) killQuiet(pid);
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

async function assertStalePeerChatEpoch(
  origin: string,
  ca: string,
  peerCredential: string,
): Promise<void> {
  const snapshot = await fetch(`${origin}/v1/fleet/snapshot?include=local-routes`, {
    tls: { ca },
    headers: { authorization: `Bearer ${TOKEN}`, "x-llamactl-declaration-provenance": "1" },
  });
  const current = (await snapshot.json()) as { declaredProvenance: unknown };
  const provenance = routingCatalog.readPeerDeclarationProvenance(current.declaredProvenance, NODE);
  const entry = provenance?.entries.find((one) => one.id === REL && one.state === "ready");
  if (entry === undefined) throw new Error("expected authenticated ready epoch");
  const path = "/v1/chat/completions";
  const body = JSON.stringify({
    model: REL,
    messages: [{ role: "user", content: "retired epoch" }],
    max_tokens: 3,
  });
  const send = (operation: "resolve" | "execute", payload: unknown): Promise<Response> =>
    fetch(`${origin}/_llamactl/peer-cold/v2/${operation}`, {
      method: "POST",
      tls: { ca },
      headers: { authorization: `Bearer ${peerCredential}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  const resolved = await send("resolve", {
    version: 2,
    requestId: crypto.randomUUID(),
    owner: NODE,
    model: REL,
    workload: entry.workload,
    artifactRevision: entry.artifactRevision,
    policyRevision: entry.policyRevision,
    path,
    deploymentEpoch: "0".repeat(64),
    bodyDigest: peerColdBodyDigest(body),
    budgetMs: 5000,
  });
  expect(resolved.status).toBe(200);
  const { receipt } = (await resolved.json()) as { receipt: string };
  expect((await send("execute", { receipt, path, body })).status).toBe(503);
}

async function readFixtureToolDelta(response: Response): Promise<Record<string, unknown>> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const event = (await response.text()).split("\n\n")[0];
  if (event?.startsWith("data: ") !== true) throw new Error("expected fixture tool SSE");
  const decoded = JSON.parse(event.slice("data: ".length)) as {
    choices: [{ delta: Record<string, unknown> }];
    usage: { prompt_tokens: number };
  };
  expect(decoded.usage.prompt_tokens).toBe(4);
  return decoded.choices[0].delta;
}

async function assertPeerToolTurns(
  send: (body: Record<string, unknown>) => Promise<Response>,
): Promise<object[]> {
  const tool = {
    type: "function",
    function: {
      name: "search_fixture",
      description: "Search the fixture",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search query" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
  };
  const user = { role: "user", content: "peer tools" };
  const first = {
    model: REL,
    messages: [user],
    tools: [tool],
    tool_choice: "auto",
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  };
  const call = await readFixtureToolDelta(await send({ ...first, max_completion_tokens: 3 }));
  expect(call).toEqual({
    role: "assistant",
    content: null,
    reasoning_content: "fixture reasoning",
    tool_calls: [
      {
        id: "call_fixture",
        type: "function",
        function: { name: "search_fixture", arguments: "{}" },
      },
    ],
  });
  const result = { role: "tool", tool_call_id: "call_fixture", content: "fixture result" };
  const next = { ...first, messages: [user, call, result] };
  const continuation = await readFixtureToolDelta(
    await send({ ...next, max_completion_tokens: 3 }),
  );
  expect(continuation["content"]).toBe("fixture tool result");
  for (const malformed of [
    { ...first, max_tokens: 0 },
    { ...first, max_tokens: 9 },
    { ...first, n: 2, max_tokens: 3 },
    {
      ...first,
      tools: [
        {
          ...tool,
          function: {
            ...tool.function,
            parameters: {
              type: "object",
              properties: { query: { $ref: "https://fixture.invalid/schema" } },
            },
          },
        },
      ],
      max_tokens: 3,
    },
    { ...first, tools: [{ type: "web_search" }], max_tokens: 3 },
    { ...first, tool_choice: { type: "function", function: { name: "unlisted" } }, max_tokens: 3 },
    { ...next, messages: [user, call, { ...result, tool_call_id: "unmatched" }], max_tokens: 3 },
    { ...next, stream: false, max_tokens: 3 },
    { ...first, temperature: 3, max_tokens: 3 },
    {
      ...next,
      messages: [user, { ...call, reasoning_content: { data: "encoded" } }, result],
      max_tokens: 3,
    },
  ]) {
    expect((await send(malformed)).status).toBe(400);
  }
  // Replayed reasoning has no per-message cap; only the byte limits bound it.
  expect(
    (
      await send({
        ...next,
        messages: [user, { ...call, reasoning_content: "x".repeat(65_537) }, result],
        max_tokens: 3,
      })
    ).status,
  ).toBe(413);
  return [first, next].flatMap((body) =>
    ["/v1/chat/completions/input_tokens", "/v1/chat/completions"].map((path) => ({
      path,
      body: JSON.stringify({ ...body, max_tokens: 3 }),
    })),
  );
}

async function assertPeerStreamCancellation(
  gateway: string,
  ca: string,
  bearer: string,
  dir: string,
): Promise<void> {
  const socket = connectTls({ host: "127.0.0.1", port: Number(new URL(gateway).port), ca });
  const first = Promise.withResolvers<boolean>();
  const body = JSON.stringify({
    model: REL,
    messages: [{ role: "user", content: "cancel-stream" }],
    max_tokens: 3,
    stream: true,
  });
  let received = "";
  socket.on("error", first.reject);
  socket.on("close", () => {
    first.resolve(false);
  });
  socket.on("data", (data: Buffer) => {
    received += data.toString();
    if (received.includes("data: fixture cancel chunk")) first.resolve(true);
  });
  try {
    socket.write(
      [
        "POST /v1/chat/completions HTTP/1.1",
        "Host: 127.0.0.1",
        `Authorization: Bearer ${bearer}`,
        "Content-Type: application/json",
        `Content-Length: ${String(Buffer.byteLength(body))}`,
        "",
        body,
      ].join("\r\n"),
    );
    expect(await first.promise).toBe(true);
    expect(received).toContain("HTTP/1.1 200");
    expect(getResidencyLeaseRegistry()?.snapshot("enabled").active).toHaveLength(1);
  } finally {
    socket.destroy();
  }
  await waitFor(
    () => existsSync(join(dir, "engine-stream-cancelled")),
    "engine socket cancellation",
    2500,
  );
  const probes = join(dir, "cancel-slot-probes");
  await waitFor(
    () => existsSync(probes) && readFileSync(probes, "utf8").split("\n").length > 2,
    "post-disconnect engine slot verification",
    1500,
  );
  expect(getResidencyLeaseRegistry()?.snapshot("enabled").active).toHaveLength(1);
  writeFileSync(join(dir, "release-cancelled-slot"), "");
  await waitFor(
    () => getResidencyLeaseRegistry()?.snapshot("enabled").active.length === 0,
    "confirmed owner lease release",
    2500,
  );
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "an authenticated HTTPS gateway routes cold and warm chat past an unmanaged peer",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-counted-peer-chat-"));
    const engine = await fixtureEngine(dir);
    const env = fixtureEnv(dir, engine.port);
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    const peerCredential = "fixture-scoped-peer-chat";
    const gatewayToken = "fixture-gateway-chat-client";
    let running: RunningAgent | undefined;
    let gateway: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const bytes = Buffer.alloc(48 * 1024, 42);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const modelDir = join(dir, "models");
      mkdirSync(modelDir);
      writeFileSync(join(modelDir, REL), bytes);
      fixtureWorkloads(join(dir, "workloads"), engine);
      const ownerCert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
      const binary = readFileSync(engine.binary);
      const fleetJournalPath = join(dir, "fleet.jsonl");
      writeFileSync(
        fleetJournalPath,
        JSON.stringify({
          kind: "fleet-snapshot",
          ts: new Date().toISOString(),
          node: NODE,
          workloads: [],
        }) + "\n",
      );
      running = await startManagedAgentServer(
        {
          ...fixtureOptions(engine.port, ownerCert, sha256, bytes.length),
          fleetJournalPath,
          managedColdModelRuns: [
            {
              workload: "enabled",
              sha256,
              maxArtifactBytes: bytes.length,
              chatInputTokens: {
                binarySha256: createHash("sha256").update(binary).digest("hex"),
                maxBinaryBytes: binary.length,
                ingress: "peer",
                functionTools: true,
              },
            },
          ],
          managedPeerColdCredentials: [
            {
              name: "gateway",
              tokenHash: hashToken(peerCredential),
              models: [REL],
              chatModels: [REL],
              toolChatModels: [REL],
            },
          ],
        },
        NODE,
        verifiedCapacity,
      );
      const gatewayDir = join(dir, "gateway");
      mkdirSync(gatewayDir);
      const gatewayCert = await generateSelfSignedCert({
        dir: gatewayDir,
        commonName: "127.0.0.1",
      });
      const resultPath = join(gatewayDir, "url");
      const input = {
        peer: {
          id: NODE,
          endpoint: running.url,
          token: TOKEN,
          certificate: ownerCert.certPem,
          fingerprint: ownerCert.fingerprint,
        },
        peerCredential,
        clientToken: gatewayToken,
        model: REL,
        certPath: gatewayCert.certPath,
        keyPath: gatewayCert.keyPath,
        resultPath,
      };
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "peer-counted-chat-gateway-fixture.ts")],
        {
          env: {
            ...process.env,
            ...fixtureEnv(gatewayDir, engine.port),
            LLAMACTL_NODE_NAME: "fixture-unmanaged-peer",
          },
          stdin: new Blob([JSON.stringify(input)]),
          stdout: "ignore",
          stderr: "inherit",
        },
      );
      gateway = child;
      await waitFor(
        () => existsSync(resultPath) || child.exitCode !== null,
        "gateway HTTPS bind",
        4000,
      );
      expect(child.exitCode).toBeNull();
      const gatewayUrl = readFileSync(resultPath, "utf8");
      expect(gatewayUrl).toMatch(/^https:\/\//);
      const request = (
        url: string,
        pem: string,
        token: string,
        content: string,
      ): Promise<Response> =>
        fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          tls: { ca: pem },
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: REL,
            messages: [{ role: "user", content }],
            max_tokens: 3,
          }),
        });
      const toolCalls = await assertPeerToolTurns((body) =>
        fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: "POST",
          tls: { ca: gatewayCert.certPem },
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      for (const content of ["peer cold", "peer warm"]) {
        const response = await request(gatewayUrl, gatewayCert.certPem, gatewayToken, content);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ fixture: "chat", usage: { prompt_tokens: 4 } });
      }
      expect((await request(running.url, ownerCert.certPem, TOKEN, "ordinary bearer")).status).toBe(
        400,
      );
      expect(
        (await request(gatewayUrl, gatewayCert.certPem, TOKEN, "wrong gateway credential")).status,
      ).toBe(401);
      expect((await request(gatewayUrl, gatewayCert.certPem, gatewayToken, "over")).status).toBe(
        400,
      );
      await assertStalePeerChatEpoch(running.url, ownerCert.certPem, peerCredential);
      expect(readFileSync(engine.starts, "utf8")).toBe("start\n");
      const calls = readFileSync(engine.chats, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line));
      const expected = (content: string, path: string): object => ({
        path,
        body: JSON.stringify({ model: REL, messages: [{ role: "user", content }], max_tokens: 3 }),
      });
      expect(calls).toEqual([
        ...toolCalls,
        expected("peer cold", "/v1/chat/completions/input_tokens"),
        expected("peer cold", "/v1/chat/completions"),
        expected("peer warm", "/v1/chat/completions/input_tokens"),
        expected("peer warm", "/v1/chat/completions"),
        expected("over", "/v1/chat/completions/input_tokens"),
      ]);
      await assertPeerStreamCancellation(gatewayUrl, gatewayCert.certPem, gatewayToken, dir);
      expect(
        (await request(gatewayUrl, gatewayCert.certPem, gatewayToken, "after cancel")).status,
      ).toBe(200);
    } finally {
      if (gateway !== undefined) {
        gateway.kill();
        await gateway.exited;
      }
      await running?.stop();
      const pid = await findTcpListenerPid("127.0.0.1", engine.port);
      if (existsSync(engine.starts) && pid !== null) killQuiet(pid);
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "managed boot stages only configured artifacts and publishes owner-bound cold proof",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-registered-cold-"));
    const engine = await fixtureEngine(dir);
    const workloadsDir = join(dir, "workloads");
    const models = join(dir, "models");
    const modelPath = join(models, REL);
    const bytes = Buffer.alloc(48 * 1024, 42);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const env = fixtureEnv(dir, engine.port);
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    let running: RunningAgent | undefined;
    try {
      mkdirSync(models);
      writeFileSync(modelPath, bytes);
      fixtureWorkloads(workloadsDir, engine);
      writeFileSync(join(models, "unlisted.gguf"), bytes);
      const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
      running = await startManagedAgentServer(
        fixtureOptions(engine.port, cert, sha256, bytes.length),
        NODE,
        verifiedCapacity,
      );
      const url = `${running.url}/v1/fleet/snapshot?include=local-routes`;
      const headers = {
        authorization: `Bearer ${TOKEN}`,
        "x-llamactl-declaration-provenance": "1",
      };
      const tls = { ca: cert.certPem };
      expect(
        (await fetch(url, { tls, headers: { "x-llamactl-declaration-provenance": "1" } })).status,
      ).toBe(401);
      const cold = await fetch(url, { tls, headers });
      expect(cold.status).toBe(200);
      const body: unknown = await cold.json();
      expect(body).toMatchObject({
        workloads: [],
        declaredProvenance: {
          schemaVersion: 1,
          entries: [
            {
              id: REL,
              workload: "enabled",
              ownerNodeId: NODE,
              kind: "ModelRun",
              state: "cold",
              artifactRevision: `sha256:${sha256}`,
            },
          ],
        },
      });
      expect(JSON.stringify(body)).toMatch(/"policyRevision":"sha256:[0-9a-f]{64}"/);
      expect(
        (await fetch(url, { tls, headers: { authorization: headers.authorization } })).status,
      ).toBe(204);
      const desiredPath = workloadPath("enabled", workloadsDir);
      const beforeReconcile = readFileSync(desiredPath, "utf8");
      const kick = await fetch(`${running.url}/trpc/reconcilerKick`, {
        tls,
        method: "POST",
        headers: { authorization: headers.authorization, "content-type": "application/json" },
        body: "{}",
      });
      expect(kick.status).toBe(412);
      expect(await kick.json()).toMatchObject({
        error: { message: "ManagedControllerOwnerConflict" },
      });
      expect(
        await reconcileOnce({
          workloadsDir,
          getClient: (node) => {
            throw new Error(`legacy reconciliation reached ${node}`);
          },
        }),
      ).toEqual({ reports: [], errors: 1 });
      expect(readFileSync(desiredPath, "utf8")).toBe(beforeReconcile);
      expect(existsSync(engine.starts)).toBe(false);

      const completionUrl = `${running.url}/v1/completions`;
      const infer = (): Promise<Response> =>
        fetch(completionUrl, {
          tls,
          method: "POST",
          headers: { authorization: headers.authorization, "content-type": "application/json" },
          body: JSON.stringify({ model: REL, prompt: [1, 2], max_tokens: 3 }),
        });
      const inference = await infer();
      expect(inference.status).toBe(200);
      expect(await inference.json()).toEqual({ fixture: "managed-owner" });
      expect(readFileSync(engine.starts, "utf8")).toBe("start\n");
      const nowReady: unknown = await (await fetch(url, { tls, headers })).json();
      expect(nowReady).toMatchObject({
        declaredProvenance: { entries: [{ state: "ready", id: REL }] },
      });
      expect(JSON.stringify(nowReady)).toMatch(/"deploymentEpoch":"[0-9a-f]{64}"/);
      savePolicy(workloadsDir, 25);
      const drifted: unknown = await (await fetch(url, { tls, headers })).json();
      expect(drifted).toMatchObject({ workloads: [{ name: "enabled", reachable: true }] });
      expect(drifted).not.toHaveProperty("declaredProvenance");
      savePolicy(workloadsDir, 24);
      const stop = await fetch(`${running.url}/trpc/serverStop`, {
        tls,
        method: "POST",
        headers: { authorization: headers.authorization, "content-type": "application/json" },
        body: JSON.stringify({ workload: "enabled" }),
      });
      expect(await stop.json()).toMatchObject({
        result: { data: { stopped: false, managedRefusal: "ManagedStopIntentRequired" } },
      });
      const desired = loadWorkloadByName("enabled", workloadsDir);
      const disabled = await fetch(`${running.url}/trpc/managedWorkloadSetEnabled`, {
        tls,
        method: "POST",
        headers: { authorization: headers.authorization, "content-type": "application/json" },
        body: JSON.stringify({ workload: "enabled", enabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({
        result: { data: { status: { phase: "Stopped", serverPid: null } } },
      });
      expect(loadWorkloadByName("enabled", workloadsDir).spec.enabled).toBe(false);
      expect((await fetch(url, { tls, headers })).status).toBe(204);
      const disabledDesired = readFileSync(desiredPath, "utf8");
      const denied = await infer();
      expect(denied.status).toBe(503);
      expect(await denied.json()).toMatchObject({
        error: { code: "model_unavailable", state: "disabled", auto_load_eligible: false },
      });
      expect(readFileSync(engine.starts, "utf8")).toBe("start\n");
      expect(readFileSync(desiredPath, "utf8")).toBe(disabledDesired);
      saveWorkload(desired, workloadsDir);
      writeFileSync(modelPath + ".replacement", bytes);
      renameSync(modelPath + ".replacement", modelPath);
      expect((await fetch(url, { tls, headers })).status).toBe(204);
    } finally {
      await running?.stop();
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "scoped declarations preserve an unrelated warm route and fence cold alias collisions",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-scope-"));
    const engine = await fixtureEngine(dir);
    const env = fixtureEnv(dir, engine.port);
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    const incumbent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const request: unknown = await req.json();
        return Response.json({ incumbent: true, request });
      },
    });
    const warmAlias = "fixture-warm-incumbent.gguf";
    const workloads = join(dir, "workloads");
    const models = join(dir, "models");
    const saveDisabledClaim = (rel: string): void => {
      saveModelHost(
        parseModelHost(`
apiVersion: llamactl/v1
kind: ModelHost
metadata: { name: disabled-legacy }
spec:
  engine: llamacpp
  node: local
  enabled: false
  binary: ${JSON.stringify(engine.binary)}
  endpoint: { host: 127.0.0.1, port: ${String(incumbent.port)} }
  hostedModels: [{ rel: ${rel} }]
`),
        workloads,
      );
    };
    let running: RunningAgent | undefined;
    try {
      const bytes = Buffer.alloc(48 * 1024, 42);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(models);
      writeFileSync(join(models, REL), bytes);
      fixtureWorkloads(workloads, engine);
      saveDisabledClaim(warmAlias);
      const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
      const options = fixtureOptions(engine.port, cert, sha256, bytes.length);
      const [coldGroup] = options.executionAdmission!;
      const warmWorkload = "warm-incumbent";
      writeModelHostState(
        {
          kind: "ModelHost",
          engine: "llamacpp",
          pid: process.pid,
          host: "127.0.0.1",
          port: incumbent.port!,
          modelAliases: [warmAlias],
          startedAt: new Date().toISOString(),
          slotSavePath: null,
        },
        { name: warmWorkload },
      );
      const prior = await openLocalAdmissionRuntime({
        storePath: managedAdmissionStorePath(join(dir, "runtime")),
        budgetGiB: () => 24,
        readPidFile: (workload) => (workload === warmWorkload ? process.pid : undefined),
      });
      try {
        const claim = prior.authority.admit({
          runtimeKey: warmWorkload,
          specDigest: "fixture-warm-generation",
          kind: "ModelHost",
          allocationGiB: 4,
        });
        if (claim.kind !== "admitted") throw new Error("incumbent was not admitted");
        const generation = prior.capture(process.pid);
        if (generation === undefined) throw new Error("incumbent generation was not verified");
        expect(prior.authority.recordGeneration(claim.claimId, claim.fenceToken, generation)).toBe(
          true,
        );
        expect(prior.authority.completeReady(claim.claimId, claim.fenceToken)).toBe(true);
      } finally {
        prior.authority.close();
      }
      const scoped = {
        ...options,
        declaredModelScope: "managed-cold-workloads" as const,
        executionAdmission: [
          { ...coldGroup!, backgroundPorts: [1] },
          {
            ...coldGroup!,
            name: "protected-incumbent",
            foregroundPorts: [incumbent.port!],
            backgroundPorts: [2],
            maxContextTokens: undefined,
            maxCompletionTokens: undefined,
          },
        ],
      };
      running = await startManagedAgentServer(scoped, NODE, verifiedCapacity);
      const tls = { ca: cert.certPem };
      const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      const snapshot = (): Promise<Response> =>
        fetch(`${running!.url}/v1/fleet/snapshot?include=local-routes`, {
          tls,
          headers: { ...headers, "x-llamactl-declaration-provenance": "1" },
        });
      const chat = (model: string): Promise<Response> =>
        fetch(`${running!.url}/v1/chat/completions`, {
          method: "POST",
          tls,
          headers,
          body: JSON.stringify({ model, messages: [{ role: "user", content: "ready" }] }),
        });
      expect(await (await snapshot()).json()).toMatchObject({
        workloads: [{ name: "warm-incumbent", models: [warmAlias], reachable: true }],
        declaredProvenance: {
          entries: [{ id: REL, workload: "enabled", ownerNodeId: NODE, state: "cold" }],
        },
      });
      const warm = await chat(warmAlias);
      const warmBody: unknown = await warm.json();
      expect({ status: warm.status, body: warmBody }).toMatchObject({
        status: 200,
        body: { incumbent: true, request: { model: warmAlias } },
      });
      expect(getResidencyLeaseRegistry()?.beginDrain("warm-incumbent").ok).toBe(true);
      expect((await chat(warmAlias)).status).toBe(503);
      saveDisabledClaim(REL);
      expect(await (await snapshot()).json()).not.toHaveProperty("declaredProvenance");
      const collided = await chat(REL);
      expect(collided.status).toBe(503);
      expect(await collided.json()).toMatchObject({
        error: { code: "model_unavailable", reason: "alias-collision" },
      });
      expect(existsSync(engine.starts)).toBe(false);
    } finally {
      await running?.stop();
      await incumbent.stop(true);
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "a new owner process republishes only the original cold-ready proof for the surviving engine",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-restart-cold-"));
    const engine = await fixtureEngine(dir);
    const env = fixtureEnv(dir, engine.port);
    const models = join(dir, "models");
    const workloads = join(dir, "workloads");
    const bytes = Buffer.alloc(48 * 1024, 42);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    const opts = fixtureOptions(engine.port, cert, sha256, bytes.length);
    const tls = { ca: cert.certPem };
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      "x-llamactl-declaration-provenance": "1",
    };
    const owner = join(import.meta.dir, "../../src/server/start-managed-agent.ts");
    const atomicWrite = join(import.meta.dir, "../../src/atomic-write.ts");
    const program = `
      import { atomicWriteFileSync } from ${JSON.stringify(atomicWrite)};
      import { startManagedAgentServer } from ${JSON.stringify(owner)};
      const { opts, node, capacity, result } = JSON.parse(process.argv.at(-1));
      const { url } = await startManagedAgentServer(opts, node, {
        nowMs: () => capacity.observedAtMs,
        readCapacity: () => capacity,
        onCapacityAudit: () => undefined,
      });
      atomicWriteFileSync(result, url);
    `;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let pid: number | null = null;
    let bootCount = 0;
    async function boot(): Promise<string> {
      const result = join(dir, `started-${String(++bootCount)}`);
      const inputs = { opts, node: NODE, capacity: verifiedCapacity.readCapacity?.(false), result };
      const spawn = Bun.spawn([process.execPath, "-e", program, JSON.stringify(inputs)], {
        env: { ...process.env, ...env },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      });
      child = spawn;
      await waitFor(
        () => existsSync(result) || spawn.exitCode !== null,
        "managed owner to bind its TLS port",
        5000,
      );
      expect(spawn.exitCode).toBeNull();
      const url = readFileSync(result, "utf8");
      expect(url).toMatch(/^https:\/\//);
      return url;
    }
    async function exitOwner(): Promise<void> {
      if (child === undefined) return;
      child.kill("SIGKILL");
      await child.exited;
      child = undefined;
    }
    async function snapshot(url: string): Promise<unknown> {
      const response = await fetch(`${url}/v1/fleet/snapshot?include=local-routes`, {
        tls,
        headers,
      });
      const body = await response.text();
      expect({ status: response.status, body }).toMatchObject({ status: 200 });
      return JSON.parse(body) as unknown;
    }
    async function infer(url: string): Promise<unknown> {
      const response = await fetch(`${url}/v1/completions`, {
        tls,
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model: REL, prompt: [1, 2], max_tokens: 3 }),
      });
      const body = await response.text();
      expect({ status: response.status, body }).toMatchObject({ status: 200 });
      return JSON.parse(body) as unknown;
    }

    try {
      mkdirSync(models);
      writeFileSync(join(models, REL), bytes);
      fixtureWorkloads(workloads, engine);
      const first = await boot();
      expect(await infer(first)).toEqual({ fixture: "managed-owner" });
      pid = await findTcpListenerPid("127.0.0.1", engine.port);
      if (pid === null) throw new Error("fixture engine never acquired its endpoint");
      const initial = await snapshot(first);
      expect(initial).toMatchObject({
        declaredProvenance: {
          schemaVersion: 1,
          entries: [{ id: REL, workload: "enabled", ownerNodeId: NODE, state: "ready" }],
        },
      });
      expect(JSON.stringify(initial)).toMatch(/"deploymentEpoch":"[0-9a-f]{64}"/);
      const expected = (initial as { declaredProvenance: unknown }).declaredProvenance;
      const firstOwner = child?.pid;
      await exitOwner();
      expect(await findTcpListenerPid("127.0.0.1", engine.port)).toBe(pid);
      const second = await boot();
      expect(child?.pid).not.toBe(firstOwner);
      expect(await snapshot(second)).toMatchObject({ declaredProvenance: expected });
      expect(await infer(second)).toEqual({ fixture: "managed-owner" });

      const receipt = join(dir, "runtime", "workloads", "enabled", "cold-launch-receipt.json");
      const original = readFileSync(receipt, "utf8");
      const stored: unknown = JSON.parse(original);
      if (typeof stored !== "object" || stored === null) throw new Error("expected launch receipt");
      const assertUnproven = async (url: string): Promise<void> => {
        const result = await snapshot(url);
        expect(result).toMatchObject({ workloads: [{ name: "enabled", reachable: true }] });
        expect(result).not.toHaveProperty("declaredProvenance");
      };

      await exitOwner();
      renameSync(receipt, receipt + ".interrupted.tmp");
      const third = await boot();
      await assertUnproven(third);
      expect(await infer(third)).toEqual({ fixture: "managed-owner" });
      await assertUnproven(third);
      await exitOwner();
      for (const diff of [{ pid: 1 }, { runtimeGeneration: "0".repeat(64) }]) {
        writeFileSync(receipt, JSON.stringify({ ...stored, ...diff }));
        await assertUnproven(await boot());
        await exitOwner();
      }

      renameSync(receipt + ".interrupted.tmp", receipt);
      savePolicy(workloads, 25);
      await assertUnproven(await boot());
      await exitOwner();
      savePolicy(workloads, 24);

      process.kill(pid, "SIGUSR2");
      await waitFor(
        async () => (await findTcpListenerPid("127.0.0.1", engine.port)) === null,
        "fixture engine to release its TCP listener",
        3000,
      );
      const replacement = Bun.serve({
        hostname: "127.0.0.1",
        port: engine.port,
        fetch: () => new Response("wrong engine"),
      });
      try {
        expect(await findTcpListenerPid("127.0.0.1", engine.port)).toBe(process.pid);
        await assertUnproven(await boot());
        await exitOwner();
      } finally {
        await replacement.stop(true);
      }
      process.kill(pid, "SIGUSR2");
      await waitFor(
        async () => (await findTcpListenerPid("127.0.0.1", engine.port)) === pid,
        "fixture engine to restore its TCP listener",
        3000,
      );
      const modelPath = join(models, REL);
      writeFileSync(modelPath + ".replacement", bytes);
      renameSync(modelPath + ".replacement", modelPath);
      await assertUnproven(await boot());
      expect(await findTcpListenerPid("127.0.0.1", engine.port)).toBe(pid);
      expect(readFileSync(engine.starts, "utf8")).toBe("start\n");
    } finally {
      await exitOwner();
      if (pid !== null) killQuiet(pid);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "only an explicit empty owner declaration inventory clears peer history",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-empty-cold-"));
    const env = {
      DEV_STORAGE: dir,
      LOCAL_AI_RUNTIME_DIR: join(dir, "runtime"),
      LLAMACTL_WORKLOADS_DIR: join(dir, "workloads"),
      LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    let running: RunningAgent | undefined;
    try {
      savePolicy(env.LLAMACTL_WORKLOADS_DIR, 24);
      const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
      const opts = {
        tokenHash: hashToken(TOKEN),
        tls: { certPath: cert.certPath, keyPath: cert.keyPath },
        advertiseMdns: false,
        declaredModels: true,
      };
      const tls = { ca: cert.certPem };
      const inventory = { "x-llamactl-declaration-inventory": "2" };
      const auth = { authorization: `Bearer ${TOKEN}` };
      const endpoint = (agent: RunningAgent): string =>
        `${agent.url}/v1/fleet/snapshot?include=local-routes`;
      running = await startManagedAgentServer(opts, NODE, verifiedCapacity);
      expect(
        (await fetch(endpoint(running), { tls, headers: { ...auth, ...inventory } })).status,
      ).toBe(204);
      await running.stop();
      running = await startManagedAgentServer(
        { ...opts, managedColdModelRuns: [] },
        NODE,
        verifiedCapacity,
      );
      const url = endpoint(running);
      expect((await fetch(url, { tls, headers: inventory })).status).toBe(401);
      expect((await fetch(url, { tls, headers: auth })).status).toBe(204);
      const response = await fetch(url, { tls, headers: { ...auth, ...inventory } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        workloads: [],
        declaredInventory: { schemaVersion: 2, ownerNodeId: NODE, complete: true, entries: [] },
      });

      const operations = env.LLAMACTL_RESIDENCY_STORE;
      renameSync(operations, operations + ".saved");
      try {
        expect((await fetch(url, { tls, headers: { ...auth, ...inventory } })).status).toBe(204);
      } finally {
        renameSync(operations + ".saved", operations);
      }
    } finally {
      await running?.stop();
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

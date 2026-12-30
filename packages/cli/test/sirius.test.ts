import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { runSirius } from "../src/commands/sirius.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { makeWriteStub, parseJsonArray, requireRecord } from "./helpers.js";

/**
 * `llamactl sirius export` reads the kubeconfig and emits a
 * sirius-compatible `LLAMACTL_NODES` payload. Tests cover the three
 * output formats (json/yaml/env), token placeholder vs inline, and
 * the cloud/local skip rules.
 */

let tmp = "";
const originalEnv = { ...process.env };

function writeConfig(
  nodes: Record<string, unknown>[],
  user: { name: string; token?: string },
): string {
  const cfg = {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home", user: user.name, defaultNode: "local" }],
    clusters: [{ name: "home", nodes }],
    users: [user],
  };
  const path = join(tmp, "config");
  writeFileSync(path, stringifyYaml(cfg));
  return path;
}

let captured = "";
const originalWrite = process.stdout.write.bind(process.stdout);

beforeEach(() => {
  delete process.env["LLAMACTL_PROVIDERS_FILE"];
  tmp = mkdtempSync(join(tmpdir(), "llamactl-sirius-"));
  captured = "";
  process.stdout.write = makeWriteStub((chunk) => {
    captured += typeof chunk === "string" ? chunk : String(chunk);
  });
});

afterEach(() => {
  process.stdout.write = originalWrite;
  rmSync(tmp, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
});

describe("llamactl sirius export", () => {
  test("emits a JSON entry per agent node with token placeholders", async () => {
    process.env["LLAMACTL_CONFIG"] = writeConfig(
      [
        { name: "local", endpoint: "inproc://local" },
        {
          name: "gpu1",
          endpoint: "https://gpu1.lan:7843",
          certificateFingerprint: "sha256:aa",
        },
      ],
      { name: "me", token: "super-secret-token" },
    );
    const code = await runSirius(["export"]);
    expect(code).toBe(0);
    const parsed = parseJsonArray(captured).map(requireRecord);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!["name"]).toBe("gpu1");
    expect(parsed[0]!["baseUrl"]).toBe("https://gpu1.lan:7843/v1");
    expect(parsed[0]!["apiKey"]).toBe("${LLAMACTL_TOKEN_GPU1}");
  });

  test("--token-inline resolves the actual token", async () => {
    process.env["LLAMACTL_CONFIG"] = writeConfig(
      [{ name: "gpu1", endpoint: "https://gpu1.lan:7843", certificateFingerprint: "sha256:aa" }],
      { name: "me", token: "super-secret" },
    );
    const code = await runSirius(["export", "--token-inline"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(captured) as { apiKey: string }[];
    expect(parsed[0]!.apiKey).toBe("super-secret");
  });

  test("--format env emits a shell-quoted export line", async () => {
    process.env["LLAMACTL_CONFIG"] = writeConfig(
      [{ name: "gpu1", endpoint: "https://gpu1.lan:7843", certificateFingerprint: "sha256:aa" }],
      { name: "me", token: "x" },
    );
    const code = await runSirius(["export", "--format", "env"]);
    expect(code).toBe(0);
    expect(captured.startsWith("export LLAMACTL_NODES='")).toBe(true);
    expect(captured).toContain('"name":"gpu1"');
    expect(captured).toContain('"baseUrl":"https://gpu1.lan:7843/v1"');
  });

  test("--format yaml emits a llamactlNodes block", async () => {
    process.env["LLAMACTL_CONFIG"] = writeConfig(
      [{ name: "gpu1", endpoint: "https://gpu1.lan:7843", certificateFingerprint: "sha256:aa" }],
      { name: "me", token: "x" },
    );
    const code = await runSirius(["export", "--format", "yaml"]);
    expect(code).toBe(0);
    expect(captured).toContain("llamactlNodes:");
    expect(captured).toContain("name: gpu1");
  });

  test("add-provider writes YAML and list-providers reads it back", async () => {
    process.env["DEV_STORAGE"] = tmp;
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
    const addCode = await runSirius(["add-provider", "openai", "--api-key-ref", "$OPENAI_API_KEY"]);
    expect(addCode).toBe(0);
    expect(captured).toContain("registered sirius provider 'openai'");

    captured = "";
    const listCode = await runSirius(["list-providers"]);
    expect(listCode).toBe(0);
    const parsed = JSON.parse(captured) as { name: string; kind: string; baseUrl: string }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.name).toBe("openai");
    expect(parsed[0]!.kind).toBe("openai");
    expect(parsed[0]!.baseUrl).toBe("https://api.openai.com/v1");
  });

  test("add-provider rejects a named provider without --api-key-ref", async () => {
    process.env["DEV_STORAGE"] = tmp;
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
    const code = await runSirius(["add-provider", "anthropic"]);
    expect(code).toBe(1);
  });

  test("add-provider openai-compatible allows anonymous (no --api-key-ref)", async () => {
    process.env["DEV_STORAGE"] = tmp;
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
    const code = await runSirius([
      "add-provider",
      "openai-compatible",
      "--name",
      "vllm",
      "--base-url",
      "http://gpu.lan:8000/v1",
    ]);
    expect(code).toBe(0);
    expect(captured).toContain("registered sirius provider 'vllm'");
  });

  test("add-provider for an existing name keeps its serves list", async () => {
    const path = join(tmp, "providers.yaml");
    process.env["DEV_STORAGE"] = tmp;
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = path;
    writeFileSync(
      path,
      stringifyYaml({
        apiVersion: "llamactl/v1",
        kind: "SiriusProviderList",
        providers: [
          {
            name: "hosted",
            kind: "openai-compatible",
            baseUrl: "https://api.example.com/v1",
            apiKeyRef: "$OLD",
            serves: [{ id: "model-a", tools: true }, "model-b"],
          },
        ],
      }),
    );
    const code = await runSirius([
      "add-provider",
      "openai-compatible",
      "--name",
      "hosted",
      "--base-url",
      "https://api.example.com/v1",
      "--api-key-ref",
      "$NEW",
    ]);
    expect(code).toBe(0);
    expect(captured).toContain("kept the existing served-model list");
    captured = "";
    await runSirius(["list-providers"]);
    const parsed = JSON.parse(captured) as { apiKeyRef: string; serves?: unknown }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.apiKeyRef).toBe("$NEW");
    expect(parsed[0]!.serves).toEqual([{ id: "model-a", tools: true }, "model-b"]);
  });

  for (const [label, args] of [
    [
      "kind",
      [
        "openai",
        "--name",
        "hosted",
        "--base-url",
        "https://api.example.com/v1",
        "--api-key-ref",
        "$NEW",
      ],
    ],
    [
      "base URL",
      ["openai-compatible", "--name", "hosted", "--base-url", "https://other.example.com/v1"],
    ],
  ] as const) {
    test(`add-provider drops the serves list when the ${label} changes`, async () => {
      const path = join(tmp, "providers.yaml");
      process.env["DEV_STORAGE"] = tmp;
      process.env["LLAMACTL_SIRIUS_PROVIDERS"] = path;
      writeFileSync(
        path,
        stringifyYaml({
          providers: [
            {
              name: "hosted",
              kind: "openai-compatible",
              baseUrl: "https://api.example.com/v1",
              serves: ["model-a"],
            },
          ],
        }),
      );
      expect(await runSirius(["add-provider", ...args])).toBe(0);
      expect(captured).toContain("dropped the served-model list");
      captured = "";
      await runSirius(["list-providers"]);
      const parsed = JSON.parse(captured) as { serves?: unknown }[];
      expect(parsed[0]!.serves).toBeUndefined();
    });
  }

  test("remove-provider deletes entries by name", async () => {
    process.env["DEV_STORAGE"] = tmp;
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
    await runSirius(["add-provider", "openai", "--api-key-ref", "$X"]);
    captured = "";
    const removeCode = await runSirius(["remove-provider", "openai"]);
    expect(removeCode).toBe(0);
    expect(captured).toContain("removed sirius provider 'openai'");
    captured = "";
    await runSirius(["list-providers"]);
    expect(JSON.parse(captured)).toEqual([]);
  });

  test("skips non-agent nodes", async () => {
    // Gateway nodes (sirius, openai-compat aggregators) are sirius's
    // own upstreams — they must not be re-exported to sirius as
    // llamactl agents. Only `kind: agent` nodes show up.
    process.env["LLAMACTL_CONFIG"] = writeConfig(
      [
        {
          name: "sirius",
          endpoint: "",
          kind: "gateway",
          cloud: {
            provider: "sirius",
            baseUrl: "http://localhost:3000/v1",
          },
        },
        { name: "gpu1", endpoint: "https://gpu1.lan:7843", certificateFingerprint: "sha256:aa" },
      ],
      { name: "me", token: "x" },
    );
    const code = await runSirius(["export"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(captured) as { name: string }[];
    expect(parsed.map((p) => p.name)).toEqual(["gpu1"]);
  });
});

test("managed resource lifecycle is disabled by default and redacted through local dispatch", async () => {
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config");
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
  const add = ["providers", "add", "openai", "review", "review-a", "gpt-6-luna=fast"];
  expect(await runSirius(add)).toBe(0);
  expect(captured).toContain("DISABLED");
  expect(captured).not.toContain("apiKeyRef");
  captured = "";
  expect(await runSirius(["providers", "list"])).toBe(0);
  expect(captured).toContain("fast");
  expect(captured).not.toContain("SIRIUS_INCLUDED_O");
  captured = "";
  expect(await runSirius(["providers", "disable", "review"])).toBe(0);
  expect(captured).toContain("DISABLED");
  captured = "";
  expect(await runSirius(["list-providers"])).toBe(0);
  expect(parseJsonArray(captured)).toEqual([]);
});

test("legacy CLI add and remove preserve managed state and reject attempted mode overrides", async () => {
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config");
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmp, "providers.yaml");
  const add = ["providers", "add", "anthropic", "review", "review-b", "claude-haiku-5-5=swift"];
  expect(await runSirius([...add, "--mode", "STRICT_INCLUDED_ONLY"])).toBe(1);
  expect(await runSirius(add)).toBe(0);
  captured = "";
  expect(await runSirius(["providers", "list"])).toBe(0);
  const before = captured;
  expect(before).toContain("DISABLED");
  expect(await runSirius(["add-provider", "openai", "--api-key-ref", "$LEGACY"])).toBe(0);
  expect(await runSirius(["remove-provider", "openai"])).toBe(0);
  captured = "";
  expect(await runSirius(["providers", "list"])).toBe(0);
  expect(captured).toBe(before);
});

test("credit forecast is gated on a matching fresh status, hides financial data in capacity and never follows redirects", async () => {
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config");
  const file = join(tmp, "providers.yaml");
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = file;
  const provider = {
    schemaVersion: 1,
    name: "review",
    kind: "openai",
    apiKeyRef: "$SIRIUS_INCLUDED_O",
    poolId: "pool-a",
    generation: 2,
    mode: "STRICT_INCLUDED_ONLY",
    models: [
      {
        upstreamModelId: "gpt-6-luna",
        publicModelIds: ["fast"],
        protocol: "responses",
        priceVersion: "gpt-6-luna-global-standard-20261212",
      },
    ],
  };
  writeFileSync(file, stringifyYaml({ providers: [], managedProviders: [provider] }));
  const pool = {
    poolId: "pool-a",
    kind: "openai",
    modelIds: ["fast"],
    availableModelIds: ["fast"],
    generation: 2,
    available: true,
    expiresAt: Date.now() + 864000000,
    evidenceUntil: Date.now() + 150000,
    grantNanos: "100",
    spentNanos: "10",
    externalNanos: "5",
    heldNanos: "0",
    marginNanos: "10",
    usableNanos: "75",
  };
  let redirect = false;
  let received = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      received++;
      if (redirect) return Response.redirect(new URL("/elsewhere", req.url).href);
      if (
        req.headers.get("authorization") !== "Bearer fixture" ||
        req.method !== "GET" ||
        new URL(req.url).pathname !== "/included/v1/status"
      )
        return new Response(null, { status: 401 });
      return Response.json({ schemaVersion: 1, pools: [pool] });
    },
  });
  try {
    process.env["SIRIUS_INCLUDED_STATUS_TOKEN"] = "fixture";
    process.env["SIRIUS_INCLUDED_STATUS_URL"] = new URL("/included/v1/status", server.url).href;
    expect(await runSirius(["credits", "status"])).toBe(0);
    expect(captured).toContain("heldNanos");
    expect(captured).not.toContain("fixture");
    captured = "";
    expect(await runSirius(["capacity"])).toBe(0);
    expect(captured).toContain("fast");
    expect(captured).toContain('"available": true');
    expect(parseJsonArray(captured).map(requireRecord)[0]?.["validUntil"]).toBe(
      pool.evidenceUntil - 120000,
    );
    expect(captured).not.toContain("Nanos");
    expect(captured).not.toContain("pool-a");
    captured = "";
    expect(await runSirius(["credits", "forecast"])).toBe(0);
    expect(captured).toContain('"backgroundNanos": "0"');
    for (const override of [
      { evidenceUntil: 0 },
      { availableModelIds: [] },
      { expiresAt: 0 },
      { generation: 3 },
      { modelIds: ["other"] },
      { usableNanos: "76" },
      { heldNanos: "1", usableNanos: "74" },
      { evidenceUntil: Date.now() + 120000 },
      { expiresAt: Date.now() + 3600000 },
      { available: false },
    ]) {
      const original = { ...pool };
      Object.assign(pool, override);
      captured = "";
      expect(await runSirius(["capacity"])).toBe(0);
      expect(captured).toContain('"available": false');
      Object.assign(pool, original);
    }
    writeFileSync(
      file,
      stringifyYaml({ providers: [], managedProviders: [{ ...provider, mode: "DISABLED" }] }),
    );
    captured = "";
    expect(await runSirius(["capacity"])).toBe(0);
    expect(captured).toContain('"available": false');
    const before = received;
    redirect = true;
    captured = "";
    expect(await runSirius(["credits", "status"])).toBe(1);
    process.env["SIRIUS_INCLUDED_STATUS_URL"] = new URL("/included/v1/capacity", server.url).href;
    expect(await runSirius(["credits", "status"])).toBe(1);
    process.env["SIRIUS_INCLUDED_STATUS_URL"] = new URL("/included/v1/status", server.url).href;
    delete process.env["SIRIUS_INCLUDED_STATUS_TOKEN"];
    process.env["SIRIUS_INCLUDED_O"] = "fixture";
    expect(await runSirius(["credits", "status"])).toBe(1);
    expect(received).toBe(before + 1);
    expect(captured).toBe("");
  } finally {
    await server.stop(true);
  }
});

test("credits audit reads only fresh supervision, without turning estimates into authority", async () => {
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config");
  const file = join(tmp, "supervision.json");
  process.env["LLAMACTL_SIRIUS_SUPERVISION"] = file;
  const at = Date.now() - 1000;
  const report = {
    poolId: "pool-a",
    revision: 2,
    generation: 4,
    state: "suspended",
    spentNanos: "645100",
    openAttempts: 0,
    heldNanos: "0",
    usableNanos: "0",
    expectedRemainingNanos: "51999354900",
    reportedPaidNanos: null,
    reportedAt: null,
    reconciled: false,
    evidenceUntil: at - 1,
    expiresAt: at + 999999,
    alerts: ["unreconciled"],
  };
  const snapshot = { at, validUntil: at + 180000, local: true, cloud: true, reports: [report] };
  const run = async (data: unknown): Promise<number> => {
    captured = "";
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return await runSirius(["credits", "audit"]);
  };
  expect(await run(snapshot)).toBe(0);
  expect(captured).toContain('"reportedPaidNanos": null');
  expect(captured).toContain('"evidenceExpired": true');
  expect(captured).toContain('"expectedRemainingNanos": "51999354900"');
  expect(captured).toContain('"advisoryOnly": true');
  for (const bad of [
    { ...snapshot, validUntil: at + 1 },
    { ...snapshot, at: at + 90000 },
    { ...snapshot, reports: [report, report] },
    { ...snapshot, reports: [{ ...report, secret: "sensitive" }] },
  ]) {
    expect(await run(bad)).toBe(1);
    expect(captured).toBe("");
  }
});

test("credits costs projects read-only cost observations without granting authority", async () => {
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config");
  const file = join(tmp, "costs.json");
  process.env["LLAMACTL_SIRIUS_SUPERVISION"] = join(tmp, "supervision.json");
  const run = async (data: unknown): Promise<number> => {
    captured = "";
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return await runSirius(["credits", "costs"]);
  };
  const at = Date.now() - 1000;
  const snapshot = {
    at,
    advisoryOnly: true,
    reports: [{ kind: "openai", poolId: "a", state: "credential_unavailable" }],
  };
  expect(await run(snapshot)).toBe(0);
  expect(JSON.parse(captured)).toEqual(snapshot);
  expect(await run({ ...snapshot, at: at - 3600000 })).toBe(1);
  expect(await run({ ...snapshot, advisoryOnly: false })).toBe(1);
  expect(await run({ ...snapshot, secret: "untrusted" })).toBe(1);
  expect(captured).toBe("");
});

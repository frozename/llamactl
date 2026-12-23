import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";

import { loadSiriusProviders, saveSiriusProviders } from "../src/config/sirius-providers.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { updateGatewayCatalog } from "../src/workload/gateway-catalog/io.js";

const model = {
  upstreamModelId: "gpt-6-luna",
  publicModelIds: ["fast"],
  protocol: "responses",
  priceVersion: "gpt-6-luna-global-standard-20261212",
};
const managed = {
  schemaVersion: 1,
  name: "review",
  kind: "openai",
  apiKeyRef: "$SIRIUS_INCLUDED_O",
  poolId: "review-a",
  generation: 1,
  mode: "DISABLED",
  models: [model],
};
const runtime = process.env["LLAMACTL_PROVIDERS_FILE"];
const old = process.env["LLAMACTL_SIRIUS_PROVIDERS"];
let dir: string;
let path: string;
beforeEach(() => {
  delete process.env["LLAMACTL_PROVIDERS_FILE"];
  dir = mkdtempSync(join(tmpdir(), "included-"));
  path = join(dir, "providers.yaml");
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = path;
  writeFileSync(path, stringify({ managedProviders: [managed] }));
});
afterEach(() => {
  if (runtime === undefined) delete process.env["LLAMACTL_PROVIDERS_FILE"];
  else process.env["LLAMACTL_PROVIDERS_FILE"] = runtime;
  rmSync(dir, { recursive: true, force: true });
  if (old === undefined) delete process.env["LLAMACTL_SIRIUS_PROVIDERS"];
  else process.env["LLAMACTL_SIRIUS_PROVIDERS"] = old;
});

test("composite updates preserve the managed sibling without exposing it to legacy readers", async () => {
  expect(loadSiriusProviders()).toEqual([]);
  await updateGatewayCatalog("sirius", () => [{ name: "other", kind: "groq" }]);
  expect(loadSiriusProviders()).toEqual([{ name: "other", kind: "groq" }]);
  expect(parse(readFileSync(path, "utf8"))).toMatchObject({ managedProviders: [managed] });
});

test("legacy writes refuse colliding names, aliases and reserved provider references", () => {
  for (const p of [
    { name: "review" },
    { name: "fast" },
    { name: "other", apiKeyRef: "$SIRIUS_INCLUDED_A" },
    { name: "other", apiKeyRef: "env:SIRIUS_INCLUDED_O" },
  ]) {
    expect(() => {
      saveSiriusProviders([{ ...p, kind: "openai" }]);
    }).toThrow();
  }
  expect(readFileSync(path, "utf8")).toBe(stringify({ managedProviders: [managed] }));
});

test("invalid and newer contracts cannot be downgraded by legacy writers", () => {
  for (const overrides of [
    { schemaVersion: 2 },
    { mode: "PAID" },
    { apiKeyRef: "sk-fixture" },
    { kind: "anthropic" },
    { poolId: "a/b" },
    { baseUrl: "https://example.invalid" },
    { generation: 2 ** 53 },
    { models: [{ ...model, publicModelIds: ["claude-sonnet-5-5"] }] },
    { models: [{ ...model, publicModelIds: ["fast", "fast"] }] },
    { models: [] },
    { models: [model, model] },
    { models: [{ ...model, protocol: "messages" }] },
    { models: [{ ...model, priceVersion: "old" }] },
    {
      models: [
        { ...model, upstreamModelId: "other", priceVersion: "other-global-standard-20261212" },
      ],
    },
  ]) {
    const source = stringify({ managedProviders: [{ ...managed, ...overrides }] });
    writeFileSync(path, source);
    expect(() => {
      saveSiriusProviders([]);
    }).toThrow();
    expect(readFileSync(path, "utf8")).toBe(source);
  }
});

test("duplicate pools, aliases, mixed generations, unknown envelope and misplaced entries fail closed", () => {
  const other = {
    ...managed,
    name: "other",
    poolId: "other",
    kind: "anthropic",
    apiKeyRef: "$SIRIUS_INCLUDED_A",
    models: [
      {
        upstreamModelId: "claude-sonnet-5-5",
        protocol: "messages",
        priceVersion: "claude-sonnet-5-5-global-standard-20261212",
        publicModelIds: ["other-fast"],
      },
    ],
  };
  for (const file of [
    { managedProviders: [managed, { ...other, poolId: managed.poolId }] },
    {
      managedProviders: [
        managed,
        { ...other, models: other.models.map((m) => ({ ...m, publicModelIds: ["fast"] })) },
      ],
    },
    { managedProviders: [managed, { ...other, generation: 2 }] },
    { managedProviders: [managed], revision: 9 },
    { providers: [managed] },
  ]) {
    writeFileSync(path, stringify(file));
    expect(() => loadSiriusProviders()).toThrow();
  }
});

test("direct cloud bindings cannot resolve Sirius-only references", async () => {
  const { providerForCloudNode } = await import("../src/providers/factory.js");
  for (const apiKeyRef of [
    "$SIRIUS_INCLUDED_O",
    "env:SIRIUS_INCLUDED_A",
    "$SIRIUS_INCLUDED_STATUS_TOKEN",
  ]) {
    expect(() =>
      providerForCloudNode(
        {
          name: "cloud",
          kind: "cloud",
          endpoint: "",
          cloud: { provider: "openai", baseUrl: "https://example.invalid", apiKeyRef },
        },
        {
          SIRIUS_INCLUDED_O: "fake",
          SIRIUS_INCLUDED_A: "fake",
          SIRIUS_INCLUDED_STATUS_TOKEN: "fake",
        },
      ),
    ).toThrow(/Sirius/);
  }
});

test("disable advances the entire generation and stale legacy writes cannot resurrect an active entry", async () => {
  const { router } = await import("../src/router.js");
  const caller = router.createCaller({});
  const legacy = [{ name: "legacy", kind: "openai" as const, apiKeyRef: "$LEGACY" }];
  writeFileSync(
    path,
    stringify({
      providers: legacy,
      managedProviders: [{ ...managed, mode: "STRICT_INCLUDED_ONLY" }],
    }),
  );
  const before = loadSiriusProviders();
  const entries = await caller.siriusProviderAdd({
    name: "judge",
    kind: "anthropic",
    poolId: "review-b",
    models: [{ upstreamModelId: "claude-sonnet-5-5", publicModelIds: ["judge-b"] }],
  });
  expect(entries.map((p) => [p.mode, p.generation])).toEqual([
    ["STRICT_INCLUDED_ONLY", 2],
    ["DISABLED", 2],
  ]);
  const disabled = await caller.siriusProviderDisable({ name: "review" });
  expect(disabled.map((p) => [p.mode, p.generation])).toEqual([
    ["DISABLED", 3],
    ["DISABLED", 3],
  ]);
  saveSiriusProviders(before);
  expect(await caller.siriusProviders()).toEqual(disabled);
  expect(loadSiriusProviders()).toEqual(legacy);
});

test("managed mutations reject missing and conflicting explicit paths, unrecognized fields and lock contention", async () => {
  const { router } = await import("../src/router.js");
  const caller = router.createCaller({});
  const before = readFileSync(path, "utf8");
  delete process.env["LLAMACTL_SIRIUS_PROVIDERS"];
  expect(
    await caller.siriusProviderDisable({ name: "review" }).catch((err: unknown) => err),
  ).toBeInstanceOf(Error);
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = path;
  process.env["LLAMACTL_PROVIDERS_FILE"] = join(dir, "other.yaml");
  expect(
    await caller.siriusProviderDisable({ name: "review" }).catch((err: unknown) => err),
  ).toBeInstanceOf(Error);
  process.env["LLAMACTL_PROVIDERS_FILE"] = path;
  expect(
    await caller
      .siriusProviderDisable({ name: "review", path: "other" } as never)
      .catch((err: unknown) => err),
  ).toBeInstanceOf(Error);
  writeFileSync(path + ".lock", "test");
  expect(() => {
    saveSiriusProviders([]);
  }).toThrow();
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("the operations template covers both providers, stays disabled and round-trips through legacy edit", async () => {
  const source = await Bun.file(
    join(import.meta.dir, "../../../docs/contracts/managed-inference/v1/disabled.yaml"),
  ).text();
  writeFileSync(path, source);
  const { inspectManagedProviders } = await import("../src/config/sirius-providers.js");
  expect(loadSiriusProviders()).toEqual([]);
  expect(inspectManagedProviders().map((p) => [p.kind, p.mode, p.models.length])).toEqual([
    ["openai", "DISABLED", 3],
    ["anthropic", "DISABLED", 3],
  ]);
  saveSiriusProviders([]);
  expect(parse(readFileSync(path, "utf8"))).toEqual(parse(source));
});

test("per-pool concurrency keys are accepted, bounded and preserved across writes", () => {
  const concurrent = { ...managed, maxActive: 4, conservativeConcurrency: true };
  writeFileSync(path, stringify({ managedProviders: [concurrent] }));
  expect(loadSiriusProviders()).toEqual([]);
  saveSiriusProviders([{ name: "other", kind: "groq" }]);
  expect(parse(readFileSync(path, "utf8"))).toMatchObject({ managedProviders: [concurrent] });
  for (const overrides of [
    { maxActive: 0 },
    { maxActive: 17 },
    { maxActive: 1.5 },
    { conservativeConcurrency: "yes" },
    { maxConcurrency: 4 },
  ]) {
    writeFileSync(path, stringify({ managedProviders: [{ ...managed, ...overrides }] }));
    expect(() => loadSiriusProviders()).toThrow();
  }
});

// Part of #522: what declared catalog availability does at the proxy

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import type { ResolvedEnv } from "../../../src/types.js";

import { BUILTIN_CATALOG } from "../../../src/catalog.js";
import { resolveEnv } from "../../../src/env.js";
import { openaiProxy } from "../../../src/index.js";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### What declared availability does at the proxy/);

function section(): string {
  expect(RAW, "missing section").toBeDefined();
  return flat(RAW ?? "");
}

function lower(): string {
  return section().toLowerCase();
}

const dirs: string[] = [];
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempEnv(extra: Record<string, string> = {}): { dir: string; env: ResolvedEnv } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-522-declared-avail-"));
  dirs.push(dir);
  return {
    dir,
    env: resolveEnv({
      DEV_STORAGE: dir,
      LOCAL_AI_RUNTIME_DIR: dir,
      LLAMA_CPP_MODELS: join(dir, "models"),
      ...extra,
    }),
  };
}

function noNetwork(): void {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("no network in doc test");
  }) as unknown as typeof fetch);
}

function okNetwork(): void {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as unknown as typeof fetch);
}

function chatRequest(model: string): Request {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

const MIMO_ID = "mimo26-flash-mopd-bpw25";
const MIMO = BUILTIN_CATALOG.find((row) => row.id === MIMO_ID);
expect(MIMO?.availability?.declared).toBe("unavailable");
if (MIMO?.availability?.declared !== "unavailable") {
  throw new Error("mimo fixture must be declared unavailable");
}
const MIMO_REL = MIMO.rel;
const REASON = MIMO.availability.reason;

const UNAVAILABLE = BUILTIN_CATALOG.filter((row) => row.availability?.declared === "unavailable");
expect(UNAVAILABLE.length).toBeGreaterThan(0);

const proxySrc = readOrEmpty(join(REPO, "packages/core/src/openaiProxy.ts"));

type ProxyErrorBody = {
  error: {
    code: string;
    type: string;
    param: string;
    reason: string;
    message: string;
  };
};

function collectSourceFiles(dir: string, files: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(path, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
}

function packageSourceFiles(): string[] {
  const files: string[] = [];
  const packagesDir = join(REPO, "packages");
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const src = join(packagesDir, pkg.name, "src");
    if (existsSync(src)) collectSourceFiles(src, files);
  }
  return files;
}

describe("#522 declared availability at the proxy", () => {
  test("places the declared-availability proxy section", () => {
    section();

    const at = doc.indexOf("### What declared availability does at the proxy");
    expect(at, "section heading present").toBeGreaterThanOrEqual(0);
    expect(at, "after reading candidate rows").toBeGreaterThan(
      doc.indexOf("### Reading candidate rows with"),
    );
    expect(at, "before residency states and exclusion").toBeLessThan(
      doc.indexOf("## Residency states and exclusion"),
    );
  });

  test("pins the proxy as the sole actor on availability", () => {
    const s = section();
    for (const needle of [
      "declaredUnavailableModels",
      "packages/core/src/openaiProxy.ts",
      "`llamactl pull`",
      "`llamactl enable`",
      "`catalog list`",
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(lower()).toContain("no other code acts on `availability`");
    expect(lower()).toContain("only prints it");

    const availabilityReaders = packageSourceFiles()
      .filter((path) => /\.availability(?![A-Za-z])/.test(readOrEmpty(path)))
      .map((path) => relative(REPO, path))
      .sort();
    expect(availabilityReaders).toEqual(["packages/core/src/openaiProxy.ts"]);

    expect(
      enclosingBody(
        readOrEmpty(join(REPO, "packages/core/src/catalog.ts")),
        "export function formatCatalogRow(",
      ),
    ).toContain("curatedMetaFields");
    expect(readOrEmpty(join(REPO, "packages/core/src/schemas.ts"))).toContain('"availability",');
  });

  test("refuses exact pins with a retryless 503", async () => {
    const s = section();
    for (const needle of [
      "503",
      "model_unavailable",
      "`model '<model>' is declared unavailable: <reason>`",
      '`param: "model"`',
      "`Retry-After`",
      "`model_not_routed`",
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(lower()).toContain("no `retry-after`");

    noNetwork();
    const { env } = tempEnv();
    const res = await openaiProxy.proxyOpenAI(chatRequest(MIMO_REL), env);
    expect(res.status).toBe(503);
    const body = (await res.json()) as ProxyErrorBody;
    expect(body.error.code).toBe("model_unavailable");
    expect(body.error.type).toBe("model_unavailable");
    expect(body.error.param).toBe("model");
    expect(body.error.reason).toBe(REASON);
    expect(body.error.message).toBe(`model '${MIMO_REL}' is declared unavailable: ${REASON}`);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    const byId = await openaiProxy.proxyOpenAI(chatRequest(MIMO_ID), env);
    expect(byId.status).toBe(503);
    const byIdBody = (await byId.json()) as ProxyErrorBody;
    expect(byIdBody.error.reason).toBe(REASON);
    expect(byIdBody.error.message).toContain(MIMO_ID);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("exempts live routes and default target ids", async () => {
    const s = section();
    for (const needle of [
      "LLAMA_CPP_DEFAULT_MODEL",
      "LLAMA_CPP_SERVER_ALIAS",
      "defaultTargetModelIds",
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(lower()).toContain("live route");

    const rejectionBody = enclosingBody(proxySrc, "function declaredUnavailableRejectionFor(");
    expect(rejectionBody).toContain("defaults.has(model)");
    expect(rejectionBody).toContain("defaults.has(rel)");
    expect(rejectionBody).toContain("getRouteMap(resolved).winner.has(rel)");
    const routeMissBody = enclosingBody(proxySrc, "function routeMissResponse(");
    const unavailableAt = routeMissBody.indexOf("declaredUnavailableRejectionFor");
    expect(unavailableAt).toBeGreaterThanOrEqual(0);
    expect(unavailableAt).toBeLessThan(routeMissBody.indexOf("modelNotRoutedResponse"));

    okNetwork();
    const { env } = tempEnv({ LLAMA_CPP_DEFAULT_MODEL: MIMO_REL });
    const res = await openaiProxy.proxyOpenAI(chatRequest(MIMO_REL), env);
    expect(res.status).not.toBe(503);
    expect(
      openaiProxy.listOpenAIModels(env).unavailable.some((entry) => entry.id === MIMO_REL),
    ).toBe(false);
  });

  test("lets the last catalog row for a rel win", async () => {
    expect(lower()).toContain("last row for a rel wins");
    expect(lower()).toContain("hand-written");
    const s = section();
    for (const needle of [
      "`catalogQualificationStages`",
      "`Catalog already contains <rel>`",
      "packages/core/src/workloadRuntime.ts",
      "packages/core/src/catalogWriter.ts",
    ]) {
      expect(s, needle).toContain(needle);
    }

    expect(readOrEmpty(join(REPO, "packages/core/src/catalogWriter.ts"))).toContain(
      "`Catalog already contains ${rel}`",
    );

    okNetwork();
    const { dir, env } = tempEnv();
    writeFileSync(
      join(dir, "curated-models.tsv"),
      `mimo-override\tMiMo override\tmimo26\treasoning\tcustom\t${MIMO_REL}\torg/override\tgguf\t{"availability":{"declared":"available"}}\n`,
    );
    expect(
      openaiProxy.listOpenAIModels(env).unavailable.some((entry) => entry.id === MIMO_REL),
    ).toBe(false);
    expect((await openaiProxy.proxyOpenAI(chatRequest(MIMO_REL), env)).status).not.toBe(503);
  });

  test("lets the last catalog row for an id win", async () => {
    expect(lower()).toContain("last row carrying that id");

    okNetwork();
    const { dir, env } = tempEnv();
    writeFileSync(
      join(dir, "curated-models.tsv"),
      `${MIMO_ID}\tMiMo redirect\tmimo26\treasoning\tcustom\tcustom/redirect.gguf\torg/redirect\tgguf\t{"availability":{"declared":"available"}}\n`,
    );
    expect((await openaiProxy.proxyOpenAI(chatRequest(MIMO_ID), env)).status).not.toBe(503);

    openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
    const byRel = await openaiProxy.proxyOpenAI(chatRequest(MIMO_REL), env);
    expect(byRel.status).toBe(503);
    const body = (await byRel.json()) as ProxyErrorBody;
    expect(body.error.reason).toBe(REASON);
  });

  test("projects declared availability through /v1/models", () => {
    const s = section();
    for (const needle of [
      "include=declared",
      "unavailable",
      "llamactl-catalog",
      "routable: false",
      "catalogId",
      "projectModelsResponseBody",
      "packages/remote/src/server/serve.ts",
      "(#qualification-and-promotion)",
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(s).not.toContain("qualification: {");

    noNetwork();
    const { env } = tempEnv();
    const full = openaiProxy.listOpenAIModels(env);
    const defaults = openaiProxy.defaultTargetModelIds(env);
    expect(full.unavailable.map((entry) => entry.id)).toEqual(
      UNAVAILABLE.map((row) => row.rel)
        .filter((rel) => !defaults.has(rel))
        .sort(),
    );

    const mimo = full.unavailable.find((entry) => entry.id === MIMO_REL);
    expect(mimo).toMatchObject({
      id: MIMO_REL,
      object: "model",
      created: 0,
      owned_by: "llamactl-catalog",
      catalogId: MIMO_ID,
      status: "unavailable",
      reason: REASON,
      routable: false,
    });

    expect(Object.keys(openaiProxy.projectModelsResponseBody(full, false))).toEqual([
      "object",
      "data",
    ]);
    const widened = openaiProxy.projectModelsResponseBody(full, true);
    expect(Array.isArray(widened.declared)).toBe(true);
    expect(Array.isArray(widened.unavailable)).toBe(true);

    const serveSrc = readOrEmpty(join(REPO, "packages/remote/src/server/serve.ts"));
    expect(serveSrc).toContain('.flatMap((v) => v.split(","))');
    expect(serveSrc).toContain('v.trim() === "declared"');
  });

  test("documents default ingress through the legacy proxy", () => {
    const s = section();
    expect(s).toContain("LLAMACTL_UNIFIED_PROXY");
    expect(s).toContain("packages/remote/src/proxy/create-proxy.ts");

    expect(readOrEmpty(join(REPO, "packages/remote/src/proxy/create-proxy.ts"))).toContain(
      "if (!unifiedProxyEnabled()) return openaiProxy.proxyOpenAI(req);",
    );
  });

  test("pins every source path the section cites", () => {
    const PINNED = [
      "packages/core/src/openaiProxy.ts",
      "packages/core/src/routing/capabilities.ts",
      "packages/core/src/workloadRuntime.ts",
      "packages/core/src/catalog.ts",
      "packages/core/src/catalogWriter.ts",
      "packages/remote/src/server/serve.ts",
      "packages/remote/src/proxy/create-proxy.ts",
    ];
    const s = section();
    for (const path of PINNED) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    const matches = [...(RAW ?? "").matchAll(/`(packages\/[^`]+\.ts)`/g)].map(
      (match) => match[1] ?? "",
    );
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) expect(PINNED, match).toContain(match);

    expect(readOrEmpty(join(REPO, "packages/core/src/routing/capabilities.ts"))).toContain(
      'reason: z.literal("model-unavailable")',
    );
    expect(s).toContain("model-unavailable");
  });

  test("corrects z13 override semantics", () => {
    section();

    const z13 = sectionBody(/^### The z13-large-gpu builtin rows/);
    expect(z13, "missing z13 section").toBeDefined();
    expect(z13 ?? "").not.toContain("There are no override semantics");
    const body = flat(z13 ?? "");
    expect(body).toContain("the proxy and the routing stage read the last row per rel");
    expect(body).toContain("(#what-declared-availability-does-at-the-proxy)");
  });
});

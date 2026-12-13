import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRemoteNodeClient } from "../src/client/node-client.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { type RunningAgent, runStartupMigration, startAgentServer } from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";
import { loadWorkload } from "../src/workload/store.js";

let dir: string;

async function rejectionOf(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected rejection");
}

// #743: the JSON health body reports the running source checkout's HEAD.
function repoHead(): string {
  const root = join(import.meta.dir, "..", "..", "..");
  const proc = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]);
  return new TextDecoder().decode(proc.stdout).trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-serve-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("startAgentServer (plain HTTP, for test isolation)", () => {
  let server: RunningAgent;
  const { token, hash } = generateToken();

  beforeEach(() => {
    server = startAgentServer({ tokenHash: hash });
  });
  afterEach(async () => {
    await server.stop();
  });

  test("/healthz responds 200 without auth", async () => {
    const resp = await fetch(`${server.url}/healthz`);
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("ok");
  });

  test("/healthz with Accept: application/json reports the build stamp", async () => {
    const resp = await fetch(`${server.url}/healthz`, {
      headers: { accept: "application/json" },
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("application/json");
    const body = (await resp.json()) as {
      status?: unknown;
      build?: { installKind?: unknown; commit?: unknown; dirty?: unknown; builtAt?: unknown };
    } | null;
    expect(body).toMatchObject({
      status: "ok",
      build: { installKind: "source", dirty: null, builtAt: null },
    });
    expect(body?.build?.commit).toBe(repoHead());
  });

  test("/health with Accept: application/json reports the build stamp", async () => {
    const resp = await fetch(`${server.url}/health`, {
      headers: { accept: "application/json" },
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("application/json");
    const body = (await resp.json()) as {
      status?: unknown;
      build?: { installKind?: unknown; commit?: unknown; dirty?: unknown; builtAt?: unknown };
    } | null;
    expect(body).toMatchObject({
      status: "ok",
      build: { installKind: "source", dirty: null, builtAt: null },
    });
    expect(body?.build?.commit).toBe(repoHead());
  });

  test("unknown path responds 404", async () => {
    const resp = await fetch(`${server.url}/nowhere`);
    expect(resp.status).toBe(404);
  });

  test("missing bearer → 401", async () => {
    const resp = await fetch(`${server.url}/trpc/env`);
    expect(resp.status).toBe(401);
    expect(resp.headers.get("www-authenticate")).toContain("Bearer");
  });

  test("bad bearer → 401", async () => {
    const resp = await fetch(`${server.url}/trpc/env`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(resp.status).toBe(401);
  });

  test("good bearer returns tRPC response for env query", async () => {
    const client = createRemoteNodeClient({ url: server.url, token });
    const env = await client.env.query();
    // env is a POJO with a LOCAL_AI_RUNTIME_DIR field. Existence is
    // the contract; value depends on the test runner's process env.
    expect(env).toBeDefined();
    expect(typeof env.LOCAL_AI_RUNTIME_DIR).toBe("string");
  });
});

describe("startAgentServer (TLS, pinned cert)", () => {
  let server: RunningAgent;
  let certPath: string;
  let keyPath: string;
  let certPem: string;
  let fingerprint: string;
  const { token, hash } = generateToken();

  beforeEach(async () => {
    const gen = await generateSelfSignedCert({
      dir,
      commonName: "127.0.0.1",
      hostnames: ["127.0.0.1", "localhost"],
    });
    certPath = gen.certPath;
    keyPath = gen.keyPath;
    certPem = gen.certPem;
    fingerprint = gen.fingerprint;
    server = startAgentServer({
      tokenHash: hash,
      tls: { certPath, keyPath },
      advertiseMdns: false,
    });
  });
  afterEach(async () => {
    await server.stop();
  });

  test("agent URL uses https", () => {
    expect(server.url.startsWith("https://")).toBe(true);
    expect(server.fingerprint).toBe(fingerprint);
  });

  test("client with pinned cert + good token round-trips env query", async () => {
    const client = createRemoteNodeClient({
      url: server.url,
      token,
      certificate: certPem,
      certificateFingerprint: fingerprint,
    });
    const env = await client.env.query();
    expect(env.LLAMA_CPP_MACHINE_MEMORY_TIER).toBeDefined();
    expect(Number(env.LLAMA_CPP_MACHINE_MEMORY_BYTES)).toBeGreaterThan(0);
  });

  test("client with tampered stored fingerprint fails construction", () => {
    const bad = fingerprint.slice(0, -1) + (fingerprint.endsWith("0") ? "1" : "0");
    expect(() =>
      createRemoteNodeClient({
        url: server.url,
        token,
        certificate: certPem,
        certificateFingerprint: bad,
      }),
    ).toThrow(/certificate fingerprint mismatch/);
  });

  test("client without CA fails TLS (self-signed cert not trusted)", async () => {
    const client = createRemoteNodeClient({ url: server.url, token });
    expect(await rejectionOf(client.env.query())).toBeInstanceOf(Error);
  });

  test("valid CA + bad token → UNAUTHORIZED", async () => {
    const { hash: wrongHash } = generateToken();
    // Fresh server with a different expected token
    const srv2 = startAgentServer({
      tokenHash: wrongHash,
      tls: { certPath, keyPath },
      advertiseMdns: false,
    });
    try {
      const client = createRemoteNodeClient({
        url: srv2.url,
        token, // mismatched
        certificate: certPem,
        certificateFingerprint: fingerprint,
      });
      // tRPC client surfaces the 401 as a generic failure (the body is
      // "unauthorized" plain text, not a tRPC error envelope). We just
      // assert the call rejects — the 401 is validated by direct fetch
      // tests above.
      expect(await rejectionOf(client.env.query())).toBeInstanceOf(Error);
    } finally {
      await srv2.stop();
    }
  });
});

describe("startAgentServer migration bootstrap", () => {
  let runtimeDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env["DEV_STORAGE"] = dir;
    runtimeDir = join(dir, "runtime");
    process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "llama-server.pid"), "12345\n");
    writeFileSync(
      join(runtimeDir, "llama-server.state"),
      JSON.stringify({
        rel: "granite/granite-4.1-8b-Q4_K_M.gguf",
        extraArgs: ["--ctx-size", "4096"],
        host: "127.0.0.1",
        port: 8181,
        binary: "/fake/bin/llama-server",
        pid: 12345,
        startedAt: new Date().toISOString(),
        tunedProfile: null,
      }),
    );
    writeFileSync(join(runtimeDir, "llama-server.log"), "legacy log");
    runStartupMigration();
  });

  afterEach(() => {
    for (const key of ["DEV_STORAGE", "LOCAL_AI_RUNTIME_DIR"]) {
      if (originalEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = originalEnv[key]!;
    }
  });

  test("re-homes legacy runtime and persists a synthesized manifest", () => {
    const manifestFiles = readdirSync(join(dir, "workloads")).filter((name) =>
      name.endsWith(".yaml"),
    );
    expect(manifestFiles).toHaveLength(1);
    const manifestName = manifestFiles[0]!.replace(/\.yaml$/, "");
    const workloadDir = join(runtimeDir, "workloads", manifestName);
    const manifestPath = join(dir, "workloads", manifestFiles[0]!);
    expect(existsSync(join(workloadDir, "llama-server.pid"))).toBe(true);
    expect(existsSync(join(workloadDir, "llama-server.state"))).toBe(true);
    expect(existsSync(join(workloadDir, "llama-server.log"))).toBe(true);
    expect(existsSync(join(runtimeDir, "llama-server.pid"))).toBe(false);
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = loadWorkload(manifestPath);
    expect(manifest.metadata.name).toMatch(/^imperative-\d+$/);
    expect(manifest.spec.node).toBe("local");
    expect(manifest.spec.target).toEqual({
      kind: "rel",
      value: "granite/granite-4.1-8b-Q4_K_M.gguf",
    });
    expect(manifest.spec.endpoint).toEqual({ host: "127.0.0.1", port: 8181 });
    expect(manifest.spec.extraArgs).toEqual(["--ctx-size", "4096"]);
    expect(manifest.spec.restartPolicy).toBe("Never");
  });
});

// RED tests for #367: /register must bound request bodies before consuming a
// single-use bootstrap token, including streamed bodies with no content-length.

import { encodeBootstrap } from "@llamactl/core/config/agent-config";
import { loadConfig } from "@llamactl/core/config/kubeconfig";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { generateBootstrapToken } from "../src/config/bootstrap-tokens.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import * as register from "../src/server/register.js";

const CAP = 64 * 1024;
const CHUNK = 16 * 1024;
const encoder = new TextEncoder();

let runtimeDir = "";
let tokensDir = "";
let kubeconfigPath = "";

function seedKubeconfig(path: string): void {
  writeFileSync(
    path,
    stringifyYaml({
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "default",
      contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "local" }],
      clusters: [
        {
          name: "home",
          nodes: [{ name: "local", endpoint: "inproc://local" }],
        },
      ],
      users: [{ name: "me", token: "initial-operator-token" }],
    }),
  );
}

function makeBlob(): string {
  return encodeBootstrap({
    url: "https://gpu1.lan:7843",
    fingerprint: "sha256:" + "a".repeat(64),
    token: "node-minted-token",
    certificate: "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n",
  });
}

function mintToken(): string {
  return generateBootstrapToken({
    nodeName: "gpu1",
    centralUrl: "https://central.lan:7843",
    dir: tokensDir,
  }).token;
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function paddedRegisterJson(token: string, blob: string, bytes: number): string {
  const render = (pad: string): string => JSON.stringify({ bootstrapToken: token, blob, pad });
  const emptyPadLength = byteLength(render(""));
  const padLength = bytes - emptyPadLength;
  if (padLength < 0) throw new Error("register payload minimum exceeds requested byte length");
  return render("x".repeat(padLength));
}

async function invokeRegister(
  req: Request,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await register.handleRegister(req, {
    bootstrapTokensDir: tokensDir,
    kubeconfigPath,
  });
  const parsed = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body: parsed };
}

async function postStringBody(
  body: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new Request("http://agent/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body,
  });
  return await invokeRegister(req);
}

function smallRegisterJson(token: string): string {
  return JSON.stringify({ bootstrapToken: token, blob: makeBlob() });
}

function expectGpu1Absent(): void {
  const cfg = loadConfig(kubeconfigPath);
  const cluster = cfg.clusters.find((c) => c.name === "home")!;
  expect(cluster.nodes.some((n) => n.name === "gpu1")).toBe(false);
}

interface InstrumentedStream {
  stream: ReadableStream<Uint8Array>;
  state: { enqueuedBytes: number; cancelCalled: boolean };
}

function makeLargeRegisterStream(token: string, blob: string): InstrumentedStream {
  const prefix = `{"bootstrapToken":"${token}","blob":"${blob}","pad":"`;
  const suffix = `"}`;
  let phase: "prefix" | "pad" | "suffix" | "closed" = "prefix";
  let padRemaining = 1024 * 1024;
  const state = { enqueuedBytes: 0, cancelCalled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (phase === "closed") return;
        let text: string;
        if (phase === "prefix") {
          text = prefix;
          phase = "pad";
        } else if (phase === "pad") {
          const take = Math.min(CHUNK, padRemaining);
          text = "x".repeat(take);
          padRemaining -= take;
          if (padRemaining === 0) phase = "suffix";
        } else {
          text = suffix;
          phase = "closed";
        }
        const bytes = encoder.encode(text);
        state.enqueuedBytes += bytes.byteLength;
        controller.enqueue(bytes);
        if (phase === "closed") controller.close();
      },
      cancel(): void {
        state.cancelCalled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

function streamOfString(body: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
}

function spiedStreamOfString(body: string): InstrumentedStream {
  const state = { enqueuedBytes: 0, cancelCalled: false };
  const bytes = encoder.encode(body);
  let sent = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (sent) {
          controller.close();
          return;
        }
        sent = true;
        state.enqueuedBytes += bytes.byteLength;
        controller.enqueue(bytes);
      },
      cancel(): void {
        state.cancelCalled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

function streamRequest(
  stream: ReadableStream<Uint8Array>,
  extraHeaders: Record<string, string> = {},
): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: stream,
    duplex: "half",
  };
  return new Request("http://agent/register", init);
}

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-register-body-bound-"));
  tokensDir = join(runtimeDir, "bootstrap-tokens");
  kubeconfigPath = join(runtimeDir, "config");
  seedKubeconfig(kubeconfigPath);
});

afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
});

describe("handleRegister request body bound", () => {
  test("exports REGISTER_MAX_BODY_BYTES as 64 KiB", () => {
    const exportedCap = (register as unknown as Record<string, unknown>)["REGISTER_MAX_BODY_BYTES"];
    expect(exportedCap).toBe(65536);
  });

  test("rejects a string body one byte over the cap without consuming the token", async () => {
    const token = mintToken();
    const blob = makeBlob();
    const oversized = paddedRegisterJson(token, blob, CAP + 1);
    expect(byteLength(oversized)).toBe(CAP + 1);

    const refused = await postStringBody(oversized);
    expect(refused.status).toBe(413);
    expect(refused.body).toEqual({ ok: false, error: "request body too large" });
    expectGpu1Absent();

    const retry = await postStringBody(smallRegisterJson(token));
    expect(retry.status).toBe(200);
    expect(retry.body["ok"]).toBe(true);
    expect(retry.body["nodeName"]).toBe("gpu1");
  });

  test("cancels an unbounded streamed body at the cap without consuming the token", async () => {
    const token = mintToken();
    const blob = makeBlob();
    const { stream, state } = makeLargeRegisterStream(token, blob);
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    };
    const req = new Request("http://agent/register", init);
    expect(req.headers.get("content-length")).toBeNull();

    const refused = await invokeRegister(req);
    expect(refused.status).toBe(413);
    expect(refused.body).toEqual({ ok: false, error: "request body too large" });
    expect(state.cancelCalled).toBe(true);
    expect(state.enqueuedBytes).toBeLessThanOrEqual(CAP + 2 * CHUNK);

    const retry = await postStringBody(smallRegisterJson(token));
    expect(retry.status).toBe(200);
    expect(retry.body["ok"]).toBe(true);
    expect(retry.body["nodeName"]).toBe("gpu1");
  });

  test("rejects a declared content-length over the cap without consuming the token", async () => {
    const token = mintToken();
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(10 * 1024 * 1024),
      },
      body: streamOfString(smallRegisterJson(token)),
      duplex: "half",
    };
    const req = new Request("http://agent/register", init);

    const refused = await invokeRegister(req);
    expect(refused.status).toBe(413);
    expect(refused.body).toEqual({ ok: false, error: "request body too large" });
    expectGpu1Absent();

    const retry = await postStringBody(smallRegisterJson(token));
    expect(retry.status).toBe(200);
    expect(retry.body["ok"]).toBe(true);
    expect(retry.body["nodeName"]).toBe("gpu1");
  });

  test("accepts a valid body exactly at the cap", async () => {
    const token = mintToken();
    const exact = paddedRegisterJson(token, makeBlob(), CAP);
    expect(byteLength(exact)).toBe(CAP);

    const res = await postStringBody(exact);
    expect(res.status).toBe(200);
    expect(res.body["ok"]).toBe(true);
    expect(res.body["nodeName"]).toBe("gpu1");
  });

  test("keeps rejecting small malformed JSON with 400", async () => {
    const res = await postStringBody("{not json");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "invalid JSON body" });
  });
  test("accepts a declared content-length exactly at the cap with a streamed body", async () => {
    const token = mintToken();
    const exact = paddedRegisterJson(token, makeBlob(), CAP);
    expect(byteLength(exact)).toBe(CAP);
    const req = streamRequest(streamOfString(exact), { "content-length": String(CAP) });
    expect(req.headers.get("content-length")).toBe(String(CAP));

    const res = await invokeRegister(req);
    expect(res.status).toBe(200);
    expect(res.body["ok"]).toBe(true);
    expect(res.body["nodeName"]).toBe("gpu1");
  });

  test("returns 400 for a POST with no body", async () => {
    const req = new Request("http://agent/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(req.body).toBeNull();

    const res = await invokeRegister(req);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "invalid JSON body" });
  });

  test("cancels the request body stream when the declared length is over the cap", async () => {
    const token = mintToken();
    const { stream, state } = spiedStreamOfString(smallRegisterJson(token));
    const req = streamRequest(stream, { "content-length": String(CAP + 1) });

    const refused = await invokeRegister(req);
    expect(refused.status).toBe(413);
    expect(refused.body).toEqual({ ok: false, error: "request body too large" });
    expect(state.cancelCalled).toBe(true);
    expect(state.enqueuedBytes).toBe(0);
    expectGpu1Absent();
  });

  test("maps a stream error during the read to 400 without consuming the token", async () => {
    const token = mintToken();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller): void {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(encoder.encode(`{"bootstrapToken":"${token}",`));
            return;
          }
          controller.error(new Error("connection reset"));
        },
      },
      { highWaterMark: 0 },
    );

    const res = await invokeRegister(streamRequest(stream));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "invalid JSON body" });
    expectGpu1Absent();

    const retry = await postStringBody(smallRegisterJson(token));
    expect(retry.status).toBe(200);
    expect(retry.body["ok"]).toBe(true);
  });

  test("bounds bodies through a real Bun.serve round trip", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        register.handleRegister(req, { bootstrapTokensDir: tokensDir, kubeconfigPath }),
    });
    try {
      const url = new URL("/register", server.url).toString();
      const token = mintToken();
      const oversized = paddedRegisterJson(token, makeBlob(), CAP + 1);
      const refused = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      });
      expect(refused.status).toBe(413);
      expect(await refused.json()).toEqual({ ok: false, error: "request body too large" });
      expectGpu1Absent();

      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: smallRegisterJson(token),
      });
      expect(ok.status).toBe(200);
      const okBody = (await ok.json()) as Record<string, unknown>;
      expect(okBody["ok"]).toBe(true);
      expect(okBody["nodeName"]).toBe("gpu1");
    } finally {
      await server.stop(true);
    }
  });
});

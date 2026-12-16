import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { startAgentServer } from "../src/server/serve.js";

test("scoped native relay uses a single Sirius hop independent of agent operations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "included-"));
  const principal = generateToken(),
    operator = generateToken(),
    upstream = generateToken();
  const calls: {
    path: string;
    auth: string | null;
    key: string | null;
    body: string;
    caller: string | null;
  }[] = [];
  let busy: Record<string, unknown> = {};
  let expires = Date.now() + 30000;
  const probe = generateToken();
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      calls.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        key: req.headers.get("idempotency-key"),
        body: await req.text(),
        caller: req.headers.get("x-consumer"),
      });
      if (new URL(req.url).pathname === "/included/v1/capacity") {
        const base = {
          protocol: "messages",
          group: "test",
          maxConcurrency: 1,
          eligibleForBackgroundWork: false,
        };
        return Response.json({
          schemaVersion: 1,
          validUntil: expires,
          resources: [
            { ...base, resource: "eligible", availability: "available", freeSlots: 1 },
            { ...base, resource: "busy", availability: "unavailable", freeSlots: 0, ...busy },
          ],
        });
      }
      return new Response("data: native\n\n", {
        headers: { "content-type": "text/event-stream", "set-cookie": "never=forward" },
      });
    },
  });
  const original = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
  const path = join(dir, "relay.json");
  const tokenFile = join(dir, "gateway");
  writeFileSync(tokenFile, upstream.token, { mode: 0o600 });
  const config = {
    schemaVersion: 1,
    port: fake.port,
    clients: [{ tokenHash: principal.hash, tokenFile }],
  };
  writeFileSync(path, JSON.stringify(config));
  process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = path;
  const agent = startAgentServer({ tokenHash: operator.hash });
  try {
    const url = agent.url + "/included/v1/";
    const body = JSON.stringify({ model: "openai-fast", input: "public fixture", stream: true });
    const request = (route: string, token: string): Promise<Response> =>
      fetch(url + route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
          "x-consumer": "forged",
          "idempotency-key": "trial",
        },
        body,
      });
    expect((await request("responses", operator.token)).status).toBe(401);
    expect((await request("status", principal.token)).status).toBe(404);
    expect((await request("responses?via=other", principal.token)).status).toBe(404);
    expect(
      (
        await fetch(agent.url + "/v1/models", {
          headers: { authorization: "Bearer " + principal.token },
        })
      ).status,
    ).toBe(401);
    expect(calls.length).toBe(0);
    const res = await request("responses", principal.token);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: native\n\n");
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(calls).toEqual([
      {
        path: "/included/v1/responses",
        auth: "Bearer " + upstream.token,
        key: "trial",
        body,
        caller: null,
      },
    ]);
    expect((await request("messages?beta=true&x=1", principal.token)).status).toBe(404);
    expect((await request("messages?beta=true", principal.token)).status).toBe(200);
    writeFileSync(
      path,
      JSON.stringify({
        ...config,
        clients: [...config.clients, { tokenHash: probe.hash, tokenFile, discoveryOnly: true }],
      }),
    );
    const models = (): Promise<Response> =>
      fetch(url + "models", { headers: { authorization: "Bearer " + probe.token } });
    expect((await request("responses", probe.token)).status).toBe(403);
    const discovery = await models();
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toEqual({
      object: "list",
      data: [{ id: "eligible", object: "model" }],
    });
    expect(calls.at(-1)?.path).toBe("/included/v1/capacity");
    for (busy of [
      { freeSlots: 1 },
      { availability: "available" },
      { eligibleForBackgroundWork: true },
      { resource: "eligible" },
    ]) {
      expect((await models()).status).toBe(503);
    }
    busy = {};
    expires = Date.now() - 1;
    expect((await models()).status).toBe(503);
    writeFileSync(path, "{}");
    expect((await request("responses", principal.token)).status).toBe(503);
    expect(calls.length).toBe(8);
    expect((await fetch(agent.url + "/healthz")).status).toBe(200);
  } finally {
    if (original === undefined) delete process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
    else process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = original;
    await agent.stop();
    await fake.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("included pool status with several slots is available whenever freeSlots exceeds zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "included-"));
  const principal = generateToken(),
    operator = generateToken(),
    upstream = generateToken();
  let snapshot: Record<string, unknown> = {};
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/included/v1/capacity") {
        return Response.json(snapshot);
      }
      return new Response("data: native\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const original = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
  const path = join(dir, "relay.json");
  const tokenFile = join(dir, "gateway");
  writeFileSync(tokenFile, upstream.token, { mode: 0o600 });
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      port: fake.port,
      clients: [{ tokenHash: principal.hash, tokenFile }],
    }),
  );
  process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = path;
  const agent = startAgentServer({ tokenHash: operator.hash });
  try {
    const models = (): Promise<Response> =>
      fetch(agent.url + "/included/v1/models", {
        headers: { authorization: "Bearer " + principal.token },
      });
    const listed = async (): Promise<string[]> => {
      const res = await models();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string; data: { id: string }[] };
      expect(body.object).toBe("list");
      return body.data.map((row) => row.id);
    };
    const pool = (fields: Record<string, unknown>): void => {
      snapshot = {
        schemaVersion: 1,
        validUntil: Date.now() + 30000,
        resources: [
          {
            resource: "pool",
            protocol: "responses",
            group: "test",
            availability: "available",
            maxConcurrency: 1,
            freeSlots: 1,
            eligibleForBackgroundWork: false,
            ...fields,
          },
        ],
      };
    };
    // Legacy single-slot payloads keep parsing and behaving identically.
    pool({});
    expect(await listed()).toEqual(["pool"]);
    pool({ availability: "unavailable", freeSlots: 0 });
    expect(await listed()).toEqual([]);
    // A pool with more than one slot is available while any slot is free.
    pool({ maxConcurrency: 3, freeSlots: 2 });
    expect(await listed()).toEqual(["pool"]);
    pool({ maxConcurrency: 3, freeSlots: 0, availability: "unavailable" });
    expect(await listed()).toEqual([]);
    // freeSlots above maxConcurrency fails closed as a schema mismatch.
    pool({ maxConcurrency: 2, freeSlots: 3 });
    expect((await models()).status).toBe(503);
  } finally {
    if (original === undefined) delete process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
    else process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = original;
    await agent.stop();
    await fake.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

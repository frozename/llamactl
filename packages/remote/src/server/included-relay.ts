import { isAbsolute } from "node:path";
import { z } from "zod";

import { lstatSync, readFileSync } from "../safe-fs.js";
import { bearerHashMatches, extractBearer } from "./auth.js";

const settings = z.strictObject({
  schemaVersion: z.literal(1),
  port: z.int().min(1).max(65535),
  clients: z
    .array(
      z.strictObject({
        tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
        discoveryOnly: z.boolean().optional(),
        tokenFile: z.string().refine(isAbsolute),
      }),
    )
    .min(1)
    .max(100),
});
const prefix = "/included/v1/";
const unavailable = (): Response =>
  Response.json({ error: { code: "included_unavailable" } }, { status: 503 });

// This ingress deliberately has no access to operator, tunnel or worker credentials.
// Sirius owns parsing, admission, cache policy, metering and retries.
export async function relayIncluded(req: Request, url: URL): Promise<Response> {
  const route = url.pathname.slice(prefix.length);
  const models = route === "models";
  const read = req.method === "GET" && (route === "capacity" || models);
  if (
    !url.pathname.startsWith(prefix) ||
    !validQuery(route, url.search) ||
    (!read && !(req.method === "POST" && ["responses", "messages"].includes(route)))
  )
    return new Response(null, { status: 404 });
  try {
    const connection = authorize(req);
    if (connection instanceof Response) return connection;
    const { port, token } = connection;
    const headers = forwardHeaders(req, read, token);
    if (headers instanceof Response) return headers;
    const response = await fetch(
      "http://127.0.0.1:" + String(port) + (models ? prefix + "capacity" : url.pathname),
      {
        method: req.method,
        headers,
        body: read ? null : req.body,
        redirect: "error",
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(100000)]),
      },
    );
    if (models) return await projectModels(response);
    return relayResponse(response);
  } catch {
    return unavailable();
  }
}

function authorize(req: Request): Response | { port: number; token: string } {
  const path = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
  if (!path || !isAbsolute(path)) return unavailable();
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o022) !== 0) return unavailable();
  const config = settings.parse(JSON.parse(readFileSync(path, "utf8")));
  const auth = extractBearer(req);
  const apiKey = req.headers.get("x-api-key");
  const credential = auth ?? apiKey;
  const matches = config.clients.filter(
    (c) => credential && bearerHashMatches(credential, c.tokenHash),
  );
  const client = matches[0];
  if (!client || matches.length !== 1 || (auth && apiKey))
    return new Response(null, { status: 401 });
  if (client.discoveryOnly && req.method !== "GET") return new Response(null, { status: 403 });
  const stat = lstatSync(client.tokenFile);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) return unavailable();
  const token = readFileSync(client.tokenFile, "utf8").trim();
  if (!token || token === credential) return unavailable();
  return { port: config.port, token };
}
function forwardHeaders(req: Request, read: boolean, token: string): Response | Headers {
  const headers = new Headers({ authorization: "Bearer " + token });
  if (!read) {
    if (
      req.headers.has("content-encoding") ||
      req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json"
    )
      return new Response(null, { status: 415 });
    const length = Number(req.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 1 || length > 1024 * 1024)
      return new Response(null, { status: 413 });
    headers.set("content-type", "application/json");
    const key = req.headers.get("idempotency-key");
    if (key) headers.set("idempotency-key", key);
  }
  return headers;
}

// Pi marks even basic Messages calls as beta. Forward only standard fields.
function validQuery(route: string, search: string): boolean {
  return !search || (route === "messages" && search === "?beta=true");
}

const capacity = z.strictObject({
  schemaVersion: z.literal(1),
  validUntil: z.int().positive(),
  resources: z
    .array(
      z
        .strictObject({
          resource: z.string().min(1).max(128),
          protocol: z.enum(["messages", "responses"]),
          group: z.string().min(1),
          availability: z.enum(["available", "unavailable"]),
          maxConcurrency: z.int().min(1).max(16),
          freeSlots: z.int().min(0),
          eligibleForBackgroundWork: z.boolean(),
        })
        .refine((row) => row.freeSlots <= row.maxConcurrency, {
          message: "freeSlots must not exceed maxConcurrency",
        }),
    )
    .max(1024),
});

function coherentCapacity(rows: z.infer<typeof capacity>["resources"]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.resource)) return false;
    seen.add(row.resource);
    const available = row.availability === "available";
    if (available !== row.freeSlots > 0) return false;
    if (row.eligibleForBackgroundWork && !available) return false;
  }
  return true;
}

async function projectModels(response: Response): Promise<Response> {
  if (response.status !== 200) {
    await response.body?.cancel();
    return unavailable();
  }
  const snapshot = capacity.parse(await response.json());
  const now = Date.now();
  if (
    snapshot.validUntil <= now ||
    snapshot.validUntil > now + 30000 ||
    !coherentCapacity(snapshot.resources)
  )
    return unavailable();
  const data = snapshot.resources
    .filter((r) => r.availability === "available" && r.freeSlots > 0)
    .map((r) => ({ id: r.resource, object: "model" }));
  return Response.json({ object: "list", data }, { headers: { "cache-control": "no-store" } });
}

function relayResponse(response: Response): Response {
  const output = new Headers({ "cache-control": "no-store" });
  for (const name of ["content-type", "retry-after", "x-request-id"]) {
    const value = response.headers.get(name);
    if (value) output.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers: output });
}

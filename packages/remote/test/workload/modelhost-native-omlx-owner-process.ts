import { readModelHostState } from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";

import { hashToken } from "../../src/server/auth.js";
import { startManagedAgentServer } from "../../src/server/start-managed-agent.js";
import { loadModelHostByName } from "../../src/workload/modelhost-store.js";

const workload = "native-omlx-fixture";
const enginePort = Number(process.env["LLAMA_CPP_PORT"]);
const token = "fixture-engine-owner";
const mode = process.argv[2];
const agent = await startManagedAgentServer(
  {
    bindHost: "127.0.0.1",
    port: 0,
    tokenHash: hashToken(token),
    advertiseMdns: false,
    executionAdmission: [
      {
        name: "fixture-group",
        foregroundPorts: [enginePort],
        backgroundPorts: [enginePort - 1],
        maxCompletionTokens: 8,
        maxQueued: 4,
        maxQueuedBytes: 4096,
        maxQueueWaitMs: 1000,
        starvationBoundMs: 1000,
        maxPerPrincipal: 2,
        foregroundConcurrency: 1,
      },
    ],
  },
  "local",
  {
    readCapacity: () => ({
      source: "linux-procfs",
      observedAtMs: Date.now(),
      physicalBytes: 64 * 1024 ** 3,
      availableBytes: 48 * 1024 ** 3,
      scope: { kind: "host-physical" },
      pressure: "normal",
      swapUsedBytes: 0,
    }),
    onCapacityAudit: () => undefined,
  },
);
try {
  const headers = { authorization: `Bearer ${token}` };
  if (mode === "launch") {
    const url = new URL(`${agent.url}/trpc/modelHostStart`);
    url.searchParams.set(
      "input",
      JSON.stringify({ workload, manifest: loadModelHostByName(workload) }),
    );
    const launch = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    const events = (await launch.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)) as { type?: string; result?: { ok?: boolean } });
    if (!events.find((event) => event.type === "done")?.result?.ok)
      throw new Error("isolated owner did not launch its private fixture");
  }
  const transition = async (action: "park" | "resume"): Promise<unknown> => {
    const response = await fetch(`${agent.url}/trpc/modelHostNativeResidency`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ workload, action }),
      signal: AbortSignal.timeout(6000),
    });
    return ((await response.json()) as { result?: { data?: unknown } }).result?.data;
  };
  const parked = mode === "cycle" ? await transition("park") : undefined;
  const resumed = mode === "cycle" ? await transition("resume") : undefined;
  const catalog = await fetch(`${agent.url}/v1/models`, {
    headers,
    signal: AbortSignal.timeout(4000),
  });
  const completion = await fetch(`${agent.url}/v1/completions`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture-model", prompt: "fixture", max_tokens: 1 }),
    signal: AbortSignal.timeout(4000),
  });
  const details = new URL(`${agent.url}/trpc/residencyStatus`);
  details.searchParams.set("input", JSON.stringify({ node: "local", includeGenerations: true }));
  const status = await fetch(details, { headers, signal: AbortSignal.timeout(4000) });
  const report = (await status.json()) as { result?: { data?: { nativeGenerations?: unknown } } };
  const catalogBody: unknown = await catalog.json();
  const completionBody: unknown = await completion.json();
  process.stdout.write(
    JSON.stringify({
      ownerPid: process.pid,
      parked,
      resumed,
      generations: report.result?.data?.nativeGenerations,
      enginePid: readModelHostState({ name: workload }, resolveEnv())?.pid,
      catalog: catalogBody,
      status: completion.status,
      completion: completionBody,
    }),
  );
} finally {
  await agent.stop();
}

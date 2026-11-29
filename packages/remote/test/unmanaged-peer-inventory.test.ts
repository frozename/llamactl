import type { PeerNode } from "@llamactl/core/config/peers";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { selectPeerColdOwner } from "../src/proxy/peer-cold-selection.js";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { hashToken } from "../src/server/auth.js";
import {
  type PeerDeclarationHistory,
  peerDeclarationIdentity,
  recordPeerDeclarationDenials,
} from "../src/server/peer-declaration-denials.js";
import { __peerSnapshotInternals } from "../src/server/peer-snapshot-poller.js";
import { type StartAgentOptions, startAgentServer } from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";
import { prepareUnmanagedPeerInventory } from "../src/server/unmanaged-peer-inventory.js";

const TOKEN = "fixture-read-only-token";
const NODE = "unmanaged-peer";
const OWNER = "candidate-owner";
const MODEL = "models/cold.gguf";
const HEADER = "x-llamactl-unmanaged-peer-inventory";
const DEFAULT_ALIASES = ["fallback.gguf", "fixture-default"];
const COLD = {
  id: MODEL,
  workload: "cold-run",
  kind: "ModelRun",
  ownerNodeId: OWNER,
  state: "cold",
  artifactRevision: `sha256:${"a".repeat(64)}`,
  policyRevision: `sha256:${"b".repeat(64)}`,
} as const;

function environmentFor(dir: string): () => void {
  const overrides = {
    LOCAL_AI_RUNTIME_DIR: join(dir, "runtime"),
    LLAMACTL_WORKLOADS_DIR: join(dir, "desired"),
    LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
    LLAMACTL_NODE_NAME: NODE,
    LLAMA_CPP_DEFAULT_MODEL: "fallback.gguf",
    LLAMA_CPP_SERVER_ALIAS: "fixture-default",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  mkdirSync(join(overrides.LOCAL_AI_RUNTIME_DIR, "workloads"), { recursive: true });
  mkdirSync(overrides.LLAMACTL_WORKLOADS_DIR);
  return (): void => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  };
}

test("authenticated opt-in attests the current local aliases and fences uncertain inventory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unmanaged-peer-inventory-"));
  const restore = environmentFor(dir);
  const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
  const journalPath = join(dir, "fleet.jsonl");
  const attestation = { schemaVersion: 1, nodeId: NODE, routeAliases: DEFAULT_ALIASES };
  const journal = {
    kind: "fleet-snapshot",
    ts: new Date().toISOString(),
    node: NODE,
    workloads: [],
    unmanagedPeerInventory: { ...attestation, routeAliases: ["stale-journal-alias"] },
  };
  writeFileSync(journalPath, JSON.stringify(journal) + "\n");
  const options = {
    nodeName: NODE,
    tokenHash: hashToken(TOKEN),
    tls: { certPath: cert.certPath, keyPath: cert.keyPath },
    advertiseMdns: false,
    fleetJournalPath: journalPath,
    unmanagedPeerInventory: true,
  } satisfies StartAgentOptions;
  const server = startAgentServer(options);
  const peer: PeerNode = {
    id: NODE,
    endpoint: server.url,
    token: TOKEN,
    certificate: cert.certPem,
    fingerprint: cert.fingerprint,
  };
  const poll = (): Promise<PeerSnapshot | null> =>
    __peerSnapshotInternals.fetchPeerSnapshot(peer, 100);
  try {
    const url = new URL("/v1/fleet/snapshot?include=local-routes", server.url);
    const request = async (headers: Record<string, string>): Promise<Response> =>
      await fetch(url, { headers, tls: { ca: cert.certPem } });
    expect((await request({ [HEADER]: "1" })).status).toBe(401);
    expect(await (await request({ authorization: `Bearer ${TOKEN}` })).json()).not.toHaveProperty(
      "unmanagedPeerInventory",
    );
    const negotiated = await request({ authorization: `Bearer ${TOKEN}`, [HEADER]: "1" });
    expect(negotiated.headers.get("cache-control")).toBe("no-store");
    expect(await negotiated.json()).toMatchObject({ unmanagedPeerInventory: attestation });
    expect(await poll()).toMatchObject({ unmanagedPeerInventory: attestation });
    expect(
      await __peerSnapshotInternals.fetchPeerSnapshot({ ...peer, id: "wrong" }, 100),
    ).toBeNull();
    const { token: _token, ...withoutToken } = peer;
    expect(await __peerSnapshotInternals.fetchPeerSnapshot(withoutToken, 100)).toBeNull();

    const workload = join(dir, "runtime", "workloads", "fixture");
    mkdirSync(workload);
    writeFileSync(join(workload, "llama-server.pid"), `${String(process.pid)}\n`);
    expect(await poll()).toBeNull();
    writeFileSync(
      join(workload, "llama-server.state"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: "8081",
        rel: "model.gguf",
        startedAt: new Date().toISOString(),
        extraArgs: ["--alias", MODEL],
      }),
    );
    expect(await poll()).toMatchObject({
      unmanagedPeerInventory: {
        ...attestation,
        routeAliases: [...DEFAULT_ALIASES, "model.gguf", MODEL],
      },
    });

    for (const path of [
      join(dir, "runtime", "managed-residency-v1"),
      join(workload, "cold-launch-receipt.json"),
      join(workload, "modelhost.start-attempt"),
      join(dir, "runtime", "llama-server.state"),
      join(dir, "runtime", "residency-admission.db-wal"),
      join(dir, "operations.sqlite"),
      join(dir, "desired", "invalid.yaml"),
    ]) {
      writeFileSync(path, "invalid");
      expect(await poll()).toBeNull();
      rmSync(path);
    }
    renameSync(join(dir, "desired"), join(dir, "old-desired"));
    mkdirSync(join(dir, "desired"));
    expect(await poll()).toBeNull();
  } finally {
    await server.stop();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an absent journal can use a pinned, owner-controlled storage mount", () => {
  const dir = mkdtempSync(join(tmpdir(), "unmanaged-peer-journal-parent-"));
  const restore = environmentFor(dir);
  const storage = join(dir, "storage");
  const link = join(dir, "storage-link");
  mkdirSync(storage);
  chmodSync(storage, 0o775);
  symlinkSync(storage, link);
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(link, "residency", "operations.sqlite");
  try {
    const read = prepareUnmanagedPeerInventory({
      nodeName: NODE,
      tokenHash: hashToken(TOKEN),
      tls: { certPath: "unused", keyPath: "unused" },
      unmanagedPeerInventory: true,
    });
    expect(read?.()).toEqual({ schemaVersion: 1, nodeId: NODE, routeAliases: DEFAULT_ALIASES });
    rmSync(link);
    symlinkSync(dir, link);
    expect(read?.()).toBeUndefined();
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-owner evidence is an exact-alias exclusion and preserves sticky managed ownership", () => {
  const peer = {
    id: NODE,
    endpoint: "https://unmanaged.invalid",
    token: TOKEN,
    certificate: "cert",
  };
  const owner = { ...peer, id: OWNER, endpoint: "https://owner.invalid" };
  const history: PeerDeclarationHistory = new Map();
  const current = { workloads: [], fetchedAt: 100, pressure: "NORMAL" } as const;
  const ownerSnapshot: PeerSnapshot = {
    ...current,
    workloads: [],
    declaredProvenance: { schemaVersion: 1, entries: [COLD] },
    declarationIdentity: peerDeclarationIdentity(owner),
  };
  const nonOwner = { schemaVersion: 1, nodeId: NODE, routeAliases: [] };
  const publish = (evidence: object, identity = peer): Map<string, PeerSnapshot> => {
    const snapshots = new Map<string, PeerSnapshot>([
      [OWNER, ownerSnapshot],
      [NODE, { ...current, workloads: [], ...evidence }],
    ]);
    recordPeerDeclarationDenials(history, [owner, identity], new Set(), snapshots);
    return snapshots;
  };
  const select = (
    snapshots: Map<string, PeerSnapshot>,
    now = 100,
    identity = peer,
  ): ReturnType<typeof selectPeerColdOwner> =>
    selectPeerColdOwner(MODEL, [owner, identity], snapshots, now);
  expect(select(publish({ unmanagedPeerInventory: nonOwner }))).toEqual(COLD);
  expect(select(publish({}))).toBeUndefined();
  expect(select(publish({ unmanagedPeerInventory: nonOwner }), 30_101)).toBeUndefined();
  expect(
    select(publish({ unmanagedPeerInventory: { ...nonOwner, routeAliases: [MODEL] } })),
  ).toBeUndefined();
  expect(
    select(
      publish({
        unmanagedPeerInventory: nonOwner,
        workloads: [{ modelId: MODEL, port: 8001 }],
      }),
    ),
  ).toBeUndefined();
  const replacement = { ...peer, certificate: "replacement-cert" };
  expect(
    select(publish({ unmanagedPeerInventory: nonOwner }, replacement), 100, replacement),
  ).toBeUndefined();

  publish({
    declaredProvenance: {
      schemaVersion: 1,
      entries: [{ ...COLD, ownerNodeId: NODE }],
    },
  });
  const retained = publish({ unmanagedPeerInventory: nonOwner });
  expect(retained.get(NODE)?.declaredDenials?.aliases.has(MODEL)).toBe(true);
  expect(select(retained)).toBeUndefined();
});

import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import type { GuardHistoryReader } from "./decode-history.js";

export type SandboxClientProcedure =
  | "sandbox.offer"
  | "sandbox.acquire"
  | "sandbox.renew"
  | "sandbox.release"
  | "sandbox.list"
  | "sandbox.events";

type SandboxKind =
  | "check"
  | "build"
  | "terminal"
  | "agent"
  | "eval"
  | "service"
  | "scratch"
  | "macos-ui";
type Flavour = "linux-container" | "darwin-native" | "linux-guest" | "darwin-vm";
type Limits = {
  memGiB: number;
  cpuPct: number;
  pids: number;
  timeoutS: number;
  outputMaxBytes: number;
};

export interface SandboxOffer {
  node: string;
  enabled: boolean;
  draining: boolean;
  os: "linux" | "darwin";
  arch: string;
  cpuCount: number;
  flavours: Flavour[];
  pool: {
    memGiB: number;
    usedGiB: number;
    cpuQuotaPct: number;
    slots: { total: number; used: number };
  };
  host: {
    load1: number;
    swapPct: number;
    swapTrend: "falling" | "steady" | "rising";
    freeDiskGiB: number;
    freeInodesPct: number;
    onAc?: boolean | undefined;
    thermal?: "nominal" | "fair" | "serious" | "critical" | undefined;
  };
  guard: {
    state: "open" | "throttled" | "closed";
    probes: { workload: string; value: number; ok: boolean }[];
  };
  kinds: SandboxKind[];
  classes: {
    id: string;
    kind: SandboxKind;
    flavours: [Flavour, ...Flavour[]];
    limits: Limits;
    maxTtlS: number;
    idleTtlS?: number | undefined;
    network: {
      runtime: "none" | "brokered" | "lease-private" | "open";
      prepare: "none" | "registry";
    };
  }[];
  toolchains: { bun: string[] };
  contract: "v1";
}

type LeaseGrant = {
  leaseId: string;
  node: string;
  expiresAt: number;
  kind: SandboxKind;
  class: string;
  flavour: Flavour;
  workspaceKey: string;
  limits: Limits;
};

type Lease = LeaseGrant & {
  client: string;
  tag: string;
  createdAt: number;
  preemptible: boolean;
  state: "active" | "released" | "expired" | "preempted";
};

type RefusalReason =
  | "SandboxDisabled"
  | "KindNotOffered"
  | "ClassUnknown"
  | "FlavourUnavailable"
  | "ToolchainMissing"
  | "PoolMemoryExhausted"
  | "CpuQuotaExhausted"
  | "ConcurrencyCap"
  | "HostMemoryHeadroomLow"
  | "LoadHigh"
  | "SwapHigh"
  | "DiskLow"
  | "InodesLow"
  | "OnBattery"
  | "ThermalHigh"
  | "InferenceGuardClosed"
  | "ClientQuotaExceeded"
  | "Draining";

type AcquireResponse =
  | (LeaseGrant & {
      ok: true;
      execToken: string;
      ssh: { host: string; port: number; user: string; hostKeyFingerprint: string };
    })
  | { ok: false; reason: RefusalReason; detail: string; retryAfterMs?: number | undefined };
type RenewResponse =
  | { ok: true; expiresAt: number; execToken: string }
  | { ok: false; reason: "Expired" | "Unknown" };
type SandboxEvent = { id: string; at: number; node: string; client: string } & (
  | { type: "refuse"; reason: RefusalReason }
  | { type: "acquire" | "renew"; leaseId: string; expiresAt: number }
  | { type: "release" | "expire" | "reap" | "preempt" | "oom"; leaseId: string }
);

type ControlRequest = { bearer: string | undefined; input: unknown };
type ControlEvent = { id: string; data: SandboxEvent };

export type ControlResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: {
        code: "UNAUTHORIZED" | "FORBIDDEN" | "BAD_REQUEST" | "INTERNAL_SERVER_ERROR";
        message: string;
      };
    };

type Handler<T, R = ControlRequest> = (request: R) => Promise<ControlResult<T>>;

export interface SandboxService {
  readonly control: {
    offer: Handler<SandboxOffer>;
    acquire: Handler<AcquireResponse>;
    renew: Handler<RenewResponse>;
    release: Handler<{ released: true }>;
    list: Handler<Lease[]>;
    events: Handler<
      AsyncIterable<ControlEvent, void, unknown>,
      ControlRequest & { signal: AbortSignal }
    >;
    drain: Handler<{ draining: boolean }>;
  };
  clientBearer(clientId: string, procedure: SandboxClientProcedure): string;
  operatorBearer(): string;
  clientIds(): readonly string[];
}

type EnabledSettings = Extract<SandboxSettings, { enabled: true }>;
type LiveClient = Pick<EnabledSettings["clients"][number], "id" | "priorityCap" | "maintenance">;

export interface SandboxServiceOptions {
  settings: EnabledSettings;
  liveSettings: () => SandboxSettings;
  liveClients: () => readonly LiveClient[];
  /**
   * agent.yaml's sandbox block as last read, or undefined when no usable block was read. Unlike
   * liveSettings it tells `enabled: false` apart from a failed read, so a disable ends leases
   * and a syntax error does not. Without it a disable leaves leases to expire.
   */
  liveBlock?: () => SandboxSettings | undefined;
  nodeName: string;
}

export interface RunningSandboxService {
  service: SandboxService;
  guardHistory?: GuardHistoryReader;
  close(): Promise<void>;
}

export type SandboxServiceFactory = (
  input: SandboxServiceOptions,
) => Promise<RunningSandboxService>;

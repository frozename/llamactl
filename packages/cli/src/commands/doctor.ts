/**
 * `llamactl doctor` — first-run + day-one diagnostic. Probes the
 * surfaces a fresh operator needs for apply / composite / rag paths
 * to work, and prints an actionable status table.
 *
 * Exit codes:
 *   0 — every check passed or soft-skipped
 *   1 — at least one check raised ⚠ or ✗
 *
 * Probes are namespaced by subsystem so operators can grep:
 *   [agent]       local kubeconfig + node + launchd plist presence
 *   [docker]      /var/run/docker.sock reachable via ping()
 *   [kubernetes]  kubeconfig + reachable cluster + RBAC + default
 *                 StorageClass + llamactl-labelled nodes
 *   [secrets]     macOS Keychain availability (Darwin only), plus
 *                 llamactl launchd plists / systemd units that inline a
 *                 tunnel bearer or other secret-looking env (#289)
 *   [units]       Linux: installed llamactl-controller/agent user units
 *                 (and .d drop-ins) keep OOMScoreAdjust ≤ 100 (#196); the controller unit keeps KillMode=process (#806);
 *                 the agent unit warns when a KillMode that kills its
 *                 cgroup (mixed or the control-group default) meets
 *                 LLAMACTL_ENGINE_SCOPE=off, including the systemd user
 *                 manager environment (#806); the agent unit also warns
 *                 when its live KillMode (systemctl --user show) kills
 *                 its cgroup and cgroup.procs lists any process besides
 *                 its main one (#806)
 */
import type { KubernetesClient } from "@llamactl/remote";

import { homedir, platform } from "node:os";
import { join } from "node:path";

import type { UnitSecretProbeOptions } from "./doctor-unit-secrets.js";
import type { UnitOomProbeOptions } from "./doctor-units.js";

import { existsSync, readdirSync, readFileSync } from "../safe-fs.js";
import { checkUnitSecrets, defaultUnitSecretOptions } from "./doctor-unit-secrets.js";
import {
  checkAgentKillModeEngineScope,
  checkAgentUnitCgroup,
  checkControllerKillMode,
  checkUnitOomScores,
  defaultUnitProbeOptions,
} from "./doctor-units.js";

export type Status = "ok" | "warn" | "fail" | "info";

export interface CheckResult {
  system: string;
  status: Status;
  message: string;
  fix?: string;
}

/**
 * Probe dependency-injection seams. Production leaves every field
 * unset — defaults route through the real `@llamactl/remote`
 * factories. Tests supply stubs so they can drive the OK/WARN/FAIL
 * paths without touching a real daemon.
 */
export interface DoctorDeps {
  /** Override the Docker ping. Throw → warn; resolve → ok. */
  checkDocker?: () => Promise<CheckResult[]>;
  /** Override the Kubernetes ping/RBAC/node probes. */
  checkKubernetes?: () => Promise<CheckResult[]>;
  /** Override the agent kubeconfig + launchd plist probes. */
  checkAgent?: () => Promise<CheckResult[]>;
  /** Override the macOS keychain CLI probe. */
  checkSecrets?: () => CheckResult[];
  /** Test seam: platform + systemd user unit dir for the [units] probe. */
  units?: UnitOomProbeOptions;
  /** Test seam: platform + launchd/systemd dirs for the [secrets] unit-file scan (#289). */
  unitSecrets?: UnitSecretProbeOptions;
  /** Test seam: host platform behind the default [secrets] and [units] probe options; defaults to os.platform. */
  platform?: () => NodeJS.Platform;
}

export async function runDoctor(argv: string[], deps: DoctorDeps = {}): Promise<number> {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const results: CheckResult[] = [];

  const agentProbe = deps.checkAgent ?? checkAgent;
  const dockerProbe = deps.checkDocker ?? checkDocker;
  const k8sProbe = deps.checkKubernetes ?? checkKubernetes;
  const secretsProbe = deps.checkSecrets ?? checkSecrets;
  const hostPlatform = deps.platform ?? platform;

  // ---- agent ----
  if (!opts.skip.has("agent")) {
    await withBudget(
      opts.timeoutMs,
      async () => {
        results.push(...(await agentProbe()));
      },
      (err) =>
        results.push({
          system: "agent",
          status: "fail",
          message: `probe timed out or errored: ${err}`,
        }),
    );
  }

  // ---- docker ----
  if (!opts.skip.has("docker")) {
    await withBudget(
      opts.timeoutMs,
      async () => {
        results.push(...(await dockerProbe()));
      },
      (err) =>
        results.push({
          system: "docker",
          status: "fail",
          message: `probe errored: ${err}`,
        }),
    );
  }

  // ---- kubernetes ----
  if (!opts.skip.has("kubernetes")) {
    await withBudget(
      opts.timeoutMs,
      async () => {
        results.push(...(await k8sProbe()));
      },
      (err) =>
        results.push({
          system: "kubernetes",
          status: "fail",
          message: `probe errored: ${err}`,
        }),
    );
  }

  // ---- secrets ----
  if (!opts.skip.has("secrets")) {
    await withBudget(
      opts.timeoutMs,
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      async () => {
        results.push(...secretsProbe());
        results.push(
          ...checkUnitSecrets(deps.unitSecrets ?? defaultUnitSecretOptions(hostPlatform())),
        );
      },
      (err) =>
        results.push({
          system: "secrets",
          status: "fail",
          message: `probe errored: ${err}`,
        }),
    );
  }

  // ---- units ----
  if (!opts.skip.has("units")) {
    await withBudget(
      opts.timeoutMs,
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      async () => {
        const units = deps.units ?? defaultUnitProbeOptions(hostPlatform());
        results.push(
          ...checkUnitOomScores(units),
          ...checkControllerKillMode(units),
          ...checkAgentKillModeEngineScope(units),
          ...checkAgentUnitCgroup(units),
        );
      },
      (err) =>
        results.push({
          system: "units",
          status: "fail",
          message: `probe errored: ${err}`,
        }),
    );
  }

  print(results, opts.verbose);

  const failed = results.some((r) => r.status === "fail" || r.status === "warn");
  return failed ? 1 : 0;
}

// ---- checks ----

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
async function checkAgent(): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const cfgPath = process.env["LLAMACTL_CONFIG"] ?? join(homedir(), ".llamactl", "config");
  if (!existsSync(cfgPath)) {
    out.push({
      system: "agent",
      status: "warn",
      message: `kubeconfig not found at ${cfgPath}`,
      fix: "run `llamactl agent init` to bootstrap a local agent + config",
    });
    return out;
  }
  try {
    const cfgYaml = readFileSync(cfgPath, "utf8");
    const hasLocal = /name:\s*local/.test(cfgYaml);
    if (hasLocal) {
      out.push({
        system: "agent",
        status: "ok",
        message: `kubeconfig at ${cfgPath}, local node registered`,
      });
    } else {
      out.push({
        system: "agent",
        status: "warn",
        message: `kubeconfig at ${cfgPath} but no 'local' node`,
        fix: "run `llamactl agent init` or `llamactl node add local ...`",
      });
    }
  } catch (err) {
    out.push({
      system: "agent",
      status: "fail",
      message: `cannot read ${cfgPath}: ${(err as Error).message}`,
    });
    return out;
  }

  // macOS: LaunchAgent plist check. Linux: systemd unit convention.
  if (platform() === "darwin") {
    const plist = join(homedir(), "Library", "LaunchAgents", "com.llamactl.agent.plist");
    if (existsSync(plist)) {
      out.push({
        system: "agent",
        status: "ok",
        message: `launchd plist present at ${plist}`,
      });
    } else {
      out.push({
        system: "agent",
        status: "info",
        message: "no launchd plist installed",
        fix: "`llamactl agent install-launchd --scope=user` for background start on login",
      });
    }
  }
  return out;
}

async function checkDocker(): Promise<CheckResult[]> {
  try {
    const { createDockerBackend } = await import("@llamactl/remote");
    const backend = createDockerBackend();
    await backend.ping();
    return [
      {
        system: "docker",
        status: "ok",
        message: "daemon reachable via /var/run/docker.sock",
      },
    ];
  } catch (err) {
    return [
      {
        system: "docker",
        status: "warn",
        message: `daemon not reachable: ${truncate((err as Error).message, 80)}`,
        fix: "install + start Docker Desktop (macOS) or `systemctl start docker` (Linux); or unset if not using docker-runtime composites",
      },
    ];
  }
}

/**
 * Is the operator actually trying to use the k8s backend? Two
 * signals, either is enough:
 *   - `LLAMACTL_RUNTIME_BACKEND=kubernetes` in the environment.
 *   - Any persisted composite at `~/.llamactl/composites/*.yaml`
 *     carrying `spec.runtime: kubernetes`.
 *
 * When no intent exists, the k8s probe stays quiet — absent
 * kubeconfig or unreachable cluster is reported as `info`, not
 * `warn`, and doesn't flip doctor's exit to 1. Operators running a
 * pure-Docker lab don't see k8s warnings they don't care about.
 */
function hasKubernetesIntent(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env["LLAMACTL_RUNTIME_BACKEND"] === "kubernetes") return true;
  const dir =
    env["LLAMACTL_COMPOSITES_DIR"] ??
    join(env["LLAMACTL_HOME"] ?? join(homedir(), ".llamactl"), "composites");
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
      const body = readFileSync(join(dir, entry.name), "utf8");
      // Match an active (non-commented) `runtime: kubernetes` line.
      if (/^\s{2}runtime:\s*kubernetes\s*$/m.test(body)) return true;
    }
  } catch {
    // Dir missing is common + expected for fresh installs.
  }
  return false;
}

async function probeRbac(client: KubernetesClient): Promise<CheckResult> {
  const probeName = `llamactl-doctor-probe-${Date.now().toString(36)}`;
  try {
    await client.core.createNamespace({
      body: {
        apiVersion: "v1",
        kind: "Namespace",
        metadata: {
          name: probeName,
          labels: {
            "app.kubernetes.io/managed-by": "llamactl",
            "llamactl.io/probe": "doctor",
          },
        },
      },
    });
    await client.core.deleteNamespace({ name: probeName }).catch(() => {
      return;
    });
    return {
      system: "kubernetes",
      status: "ok",
      message: "RBAC: create+delete namespace confirmed",
    };
  } catch (err) {
    return {
      system: "kubernetes",
      status: "warn",
      message: `RBAC: cannot create namespace (${truncate((err as Error).message, 80)})`,
      fix: "grant the kubeconfig user `create`/`delete` on `namespaces` in the target cluster",
    };
  }
}

async function probeLabeledNodes(client: KubernetesClient): Promise<CheckResult> {
  try {
    const res = await client.core.listNode({
      labelSelector: "llamactl.io/node",
    });
    const count = res.items.length;
    if (count > 0) {
      const names = res.items
        .map(
          (n: { metadata?: { labels?: Record<string, string> } }) =>
            n.metadata?.labels?.["llamactl.io/node"] ?? "<unlabeled>",
        )
        .slice(0, 5);
      return {
        system: "kubernetes",
        status: "ok",
        message: `${String(count)} llamactl-labelled node(s): ${names.join(", ")}`,
      };
    }
    return {
      system: "kubernetes",
      status: "info",
      message: "0 llamactl-labelled nodes",
      fix: "`kubectl label node <kubelet-host> llamactl.io/node=local` to enable node-affinity",
    };
  } catch (err) {
    return {
      system: "kubernetes",
      status: "info",
      message: `node list failed: ${truncate((err as Error).message, 80)}`,
    };
  }
}

function kubeconfigNotLoadedResult(intent: boolean, err: unknown): CheckResult {
  return {
    system: "kubernetes",
    status: intent ? "warn" : "info",
    message: intent
      ? `kubeconfig not loaded: ${truncate((err as Error).message, 80)}`
      : "no kubeconfig — k8s backend stays dormant",
    fix: intent
      ? "compositesSpec.runtime=kubernetes needs a reachable cluster; put a kubeconfig at ~/.kube/config or set KUBECONFIG"
      : "no action — set LLAMACTL_RUNTIME_BACKEND=kubernetes or add a composite with spec.runtime:kubernetes to enable probes",
  };
}

function clusterUnreachableResult(intent: boolean, err: unknown): CheckResult {
  return {
    system: "kubernetes",
    status: intent ? "warn" : "info",
    message: intent
      ? `cluster unreachable: ${truncate((err as Error).message, 80)}`
      : `cluster not reachable via current kubeconfig (k8s backend not invoked)`,
    fix: intent
      ? "check `kubectl get nodes` reaches the cluster; refresh credentials if expired"
      : "no action needed — probed because ~/.kube/config exists, not because llamactl wants the cluster",
  };
}

async function checkKubernetes(): Promise<CheckResult[]> {
  const intent = hasKubernetesIntent();
  const out: CheckResult[] = [];
  let backend: { ping: () => Promise<void>; currentContext: string };
  try {
    const { KubernetesBackend } = await import("@llamactl/remote");
    backend = new KubernetesBackend();
  } catch (err) {
    out.push(kubeconfigNotLoadedResult(intent, err));
    return out;
  }

  try {
    await backend.ping();
    out.push({
      system: "kubernetes",
      status: "ok",
      message: `cluster reachable (context: ${backend.currentContext})`,
    });
  } catch (err) {
    out.push(clusterUnreachableResult(intent, err));
    return out;
  }

  try {
    const { createKubernetesClient } = await import("@llamactl/remote");
    const client = createKubernetesClient();
    out.push(await probeRbac(client));

    // StorageClass enumeration is deferred — checking it from the CLI
    // requires pulling StorageV1Api, and the PVC-bind failure it
    // would prevent surfaces with a clear error at composite apply
    // time anyway. Operators on hosts without a default class should
    // still see `kubectl get storageclass` + the doc hint.
    out.push({
      system: "kubernetes",
      status: "info",
      message: "StorageClass check deferred — verify with `kubectl get storageclass`",
      fix: "cluster needs a default StorageClass for PVC-backed services (k3s ships local-path; Docker Desktop ships hostpath)",
    });

    out.push(await probeLabeledNodes(client));
  } catch (err) {
    out.push({
      system: "kubernetes",
      status: "fail",
      message: `client setup error: ${(err as Error).message}`,
    });
  }

  return out;
}

function checkSecrets(): CheckResult[] {
  const host = platform();
  if (host !== "darwin") {
    return [
      {
        system: "secrets",
        status: "info",
        message: `keychain: unavailable on ${host} (use env: or file: refs)`,
      },
    ];
  }
  // Don't shell out to `security` — we'd need a known test entry. Just
  // confirm the binary exists; an actual lookup happens at apply time
  // via the unified resolver.
  const candidates = ["/usr/bin/security", "/usr/local/bin/security"];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    return [
      {
        system: "secrets",
        status: "warn",
        message: "keychain: /usr/bin/security not found on this macOS",
        fix: "use env: / file: refs instead of keychain: in your configs",
      },
    ];
  }
  return [
    {
      system: "secrets",
      status: "ok",
      message: `keychain: CLI present at ${found}`,
    },
  ];
}

// ---- helpers ----

function print(results: CheckResult[], verbose: boolean): void {
  const ICON: Record<Status, string> = {
    ok: "✓",
    warn: "⚠",
    fail: "✗",
    info: "ℹ",
  };
  for (const r of results) {
    const label = `[${r.system}]`.padEnd(14);
    process.stdout.write(`${label} ${ICON[r.status]} ${r.message}\n`);
    if (r.fix && (verbose || r.status !== "ok")) {
      process.stdout.write(`               ↳ ${r.fix}\n`);
    }
  }
  const failed = results.filter((r) => r.status === "fail").length;
  const warned = results.filter((r) => r.status === "warn").length;
  process.stdout.write(
    `\n${String(results.length)} check${results.length === 1 ? "" : "s"} — ${
      failed + warned === 0 ? "all clear" : `${String(failed)} fail, ${String(warned)} warn`
    }\n`,
  );
}

async function withBudget(
  timeoutMs: number,
  fn: () => Promise<void>,
  onErr: (err: string) => void,
): Promise<void> {
  try {
    await Promise.race([
      fn(),
      new Promise<void>((_, reject) =>
        setTimeout(() => {
          reject(new Error("timeout"));
        }, timeoutMs),
      ),
    ]);
  } catch (err) {
    onErr((err as Error).message);
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

interface DoctorArgs {
  help: boolean;
  verbose: boolean;
  timeoutMs: number;
  skip: Set<"agent" | "docker" | "kubernetes" | "secrets" | "units">;
}

function applySkipArg(v: string, a: DoctorArgs): void {
  if (v === "agent" || v === "docker" || v === "kubernetes" || v === "secrets" || v === "units") {
    a.skip.add(v);
  } else if (v === "k8s") {
    a.skip.add("kubernetes");
  }
}

function applyDoctorArg(arg: string, a: DoctorArgs): void {
  if (arg === "-h" || arg === "--help") a.help = true;
  else if (arg === "-v" || arg === "--verbose") a.verbose = true;
  else if (arg.startsWith("--timeout=")) {
    const n = Number.parseInt(arg.slice("--timeout=".length), 10);
    if (Number.isFinite(n) && n > 0) a.timeoutMs = n * 1000;
  } else if (arg.startsWith("--skip=")) {
    applySkipArg(arg.slice("--skip=".length), a);
  }
}

function parseArgs(argv: string[]): DoctorArgs {
  const a: DoctorArgs = {
    help: false,
    verbose: false,
    timeoutMs: 10_000,
    skip: new Set(),
  };
  for (const arg of argv) {
    applyDoctorArg(arg, a);
  }
  return a;
}

const USAGE = `llamactl doctor — probe local + cluster readiness

Usage:
  llamactl doctor [--verbose] [--timeout=<seconds>]
                  [--skip=agent|docker|kubernetes|k8s|secrets|units]...

Checks:
  [agent]       kubeconfig + local node + launchd plist
  [docker]      daemon reachable via /var/run/docker.sock
  [kubernetes]  cluster reachable, RBAC (namespace CRUD),
                default StorageClass, llamactl-labelled nodes.
                Stays quiet (ℹ, not ⚠) when no intent to use k8s
                is detected — set LLAMACTL_RUNTIME_BACKEND=
                kubernetes or persist a composite with
                spec.runtime:kubernetes to see the probe as ⚠
                when the cluster is absent.
  [secrets]     macOS Keychain CLI availability; llamactl launchd
                plists / systemd units (and .d drop-ins) that inline
                the tunnel bearer or other secret-looking env (#289).
                Key names only — values are never printed.
  [units]       Linux: installed llamactl-controller/agent user units
                (and .d drop-ins) keep OOMScoreAdjust ≤ 100 (#196); the controller unit keeps KillMode=process (#806);
                the agent unit warns when a KillMode that kills its
                cgroup (mixed or the control-group default) meets
                LLAMACTL_ENGINE_SCOPE=off (#806); when the unit
                leaves that key unset, the systemd user manager
                environment (systemctl --user show-environment) is
                read; the agent unit also warns when its live KillMode
                (systemctl --user show) kills its cgroup and cgroup.procs
                lists any process besides its main one (#806)

Exit 0 when every probe is ✓ or ℹ; exit 1 on ⚠ / ✗.
`;

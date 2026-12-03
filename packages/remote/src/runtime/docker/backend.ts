import { resolveSecret } from "@llamactl/core/config/secret";
/**
 * Docker Engine backend. Implements `RuntimeBackend` against the
 * Docker Engine API v1.54 over a unix socket.
 *
 * Every call cites its swagger operationId (see
 * `moby/moby/api/swagger.yaml` on the upstream moby repo). Keep the
 * citations when refactoring — they're the contract the next
 * reader uses to verify what shape the daemon expects.
 *
 * Idempotency model:
 *   1. `inspectService` — 404 means "doesn't exist, create fresh".
 *   2. Present + `specHash` label matches → leave alone.
 *   3. Present + label mismatch → stop + remove + recreate.
 *   4. Present but stopped → remove + recreate (simpler than
 *      deciding whether restart is safe).
 *
 * Platform handling:
 *   - Apple Silicon (`arm64`) vs Intel (`amd64`) is the common trap.
 *   - Before create we `GET /images/{ref}/json` and compare
 *     `Architecture`/`Os` to the host. Mismatch → `platform-mismatch`
 *     with a clear error; the daemon would otherwise surface a
 *     less-friendly "no matching manifest" near the start stage.
 */
import { arch as nodeArch, platform as nodePlatform } from "node:os";

import type {
  ImageRef,
  PortMapping,
  RemoveServiceOptions,
  RuntimeBackend,
  ServiceDeployment,
  ServiceFilter,
  ServiceInstance,
  ServiceRef,
  VolumeMount,
} from "../backend.js";

import { RuntimeError } from "../errors.js";
import { LABEL_KEYS, MANAGED_BY_VALUE } from "../labels.js";
import {
  createDockerClient,
  type DockerClient,
  type DockerClientOptions,
  drainNdjson,
  failWith,
  parseJsonOrThrow,
} from "./client.js";

const STOP_TIMEOUT_SECONDS = 10;

export interface DockerBackendOptions extends DockerClientOptions {
  /**
   * Override the host arch / OS we compare image manifests against.
   * Tests inject to exercise `platform-mismatch` deterministically;
   * production callers should leave these unset.
   */
  hostArch?: string;
  hostOs?: string;
}

export function createDockerBackend(opts: DockerBackendOptions = {}): RuntimeBackend {
  return new DockerBackend(opts);
}

export class DockerBackend implements RuntimeBackend {
  readonly kind = "docker";
  private readonly client: DockerClient;
  private readonly hostArchOverride: string | undefined;
  private readonly hostOsOverride: string | undefined;
  private daemonPlatformCache: { os: string; arch: string } | null = null;

  constructor(opts: DockerBackendOptions = {}) {
    this.client = createDockerClient(opts);
    this.hostArchOverride = opts.hostArch !== undefined ? normalizeArch(opts.hostArch) : undefined;
    this.hostOsOverride = opts.hostOs !== undefined ? normalizeOs(opts.hostOs) : undefined;
  }

  /**
   * Query the Docker daemon's reported OS/Arch (memoized). Compared
   * against image manifests so platform validation reflects what the
   * daemon can actually run — not the Node host's `process.platform`,
   * which misreports Docker Desktop (linux VM) as `darwin`/`win32`.
   * Explicit constructor opts still win for tests.
   */
  private async getDaemonPlatform(): Promise<{ os: string; arch: string }> {
    if (this.daemonPlatformCache) return this.daemonPlatformCache;
    if (this.hostOsOverride !== undefined && this.hostArchOverride !== undefined) {
      this.daemonPlatformCache = {
        os: this.hostOsOverride,
        arch: this.hostArchOverride,
      };
      return this.daemonPlatformCache;
    }
    const res = await this.client.request("/info");
    const info = await parseJsonOrThrow<{ OSType?: string; Architecture?: string }>(
      res,
      "backend-unreachable",
      "docker info",
    );
    this.daemonPlatformCache = {
      os: this.hostOsOverride ?? normalizeOs(info.OSType ?? nodePlatform()),
      arch: this.hostArchOverride ?? normalizeArch(info.Architecture ?? nodeArch()),
    };
    return this.daemonPlatformCache;
  }

  // swagger: operationId=SystemPing (GET /_ping)
  async ping(): Promise<void> {
    const res = await this.client.request("/_ping");
    if (!res.ok) {
      throw await failWith("backend-unreachable", res, "docker ping");
    }
    // Body is the literal string "OK" — release it unread so the
    // connection is not held open by an undrained response.
    await res.body?.cancel().catch(() => undefined);
  }

  async ensureService(spec: ServiceDeployment): Promise<ServiceInstance> {
    if (!spec.image.tag || spec.image.tag.length === 0) {
      throw new RuntimeError(
        "spec-invalid",
        `image.tag is required (got empty for ${spec.image.repository})`,
      );
    }

    const existing = await this.inspectService({ name: spec.name });
    if (existing?.specHash === spec.specHash && existing.running) {
      return existing;
    }
    if (existing) {
      // Drift or stopped — recreate. Simpler + more predictable than
      // trying to patch in-place.
      await this.removeService({ name: spec.name });
    }

    await this.ensureImageCompatible(spec.image);
    const id = await this.createContainer(spec);
    try {
      await this.startContainer(id);
    } catch (err) {
      // The container was created but failed to start (port conflict,
      // bad image, etc.). Leaving it would orphan a stopped container
      // that future ensureService calls would treat as drift. Remove
      // it (404/not-found tolerant) before rethrowing the ORIGINAL
      // start failure — cleanup errors must not mask it.
      await this.removeService({ name: spec.name }).catch(() => undefined);
      throw err;
    }
    const inspected = await this.inspectService({ name: spec.name });
    if (!inspected) {
      throw new RuntimeError(
        "start-failed",
        `container '${spec.name}' disappeared immediately after start`,
      );
    }
    return inspected;
  }

  // swagger: operationId=ContainerDelete (DELETE /containers/{id})
  // Stops first via operationId=ContainerStop when the container is
  // running; DELETE on an already-stopped container works without it.
  //
  // `opts.purgeVolumes` maps to the Docker `v` query flag which reaps
  // **anonymous** volumes tied to the container. Named volumes
  // (`spec.volumes[].name`) and bind mounts (`hostPath`) are not
  // touched — see `RemoveServiceOptions` docs.
  async removeService(ref: ServiceRef, opts?: RemoveServiceOptions): Promise<void> {
    // swagger: operationId=ContainerStop (POST /containers/{id}/stop)
    const stopRes = await this.client.request(`/containers/${encodeURIComponent(ref.name)}/stop`, {
      method: "POST",
      query: { t: STOP_TIMEOUT_SECONDS },
    });
    // 204 stopped, 304 already stopped, 404 doesn't exist — all fine
    if (!stopRes.ok && stopRes.status !== 304 && stopRes.status !== 404) {
      throw await failWith("backend-unreachable", stopRes, `stop ${ref.name}`);
    }

    const delRes = await this.client.request(`/containers/${encodeURIComponent(ref.name)}`, {
      method: "DELETE",
      query: { force: true, v: opts?.purgeVolumes ?? false },
    });
    if (!delRes.ok && delRes.status !== 404) {
      throw await failWith("backend-unreachable", delRes, `remove ${ref.name}`);
    }
  }

  // swagger: operationId=ContainerInspect (GET /containers/{id}/json)
  async inspectService(ref: ServiceRef): Promise<ServiceInstance | null> {
    const res = await this.client.request(`/containers/${encodeURIComponent(ref.name)}/json`);
    if (res.status === 404) return null;
    const body = await parseJsonOrThrow<ContainerInspectResponse>(
      res,
      "backend-unreachable",
      `inspect ${ref.name}`,
    );
    return toServiceInstance(body);
  }

  // swagger: operationId=ContainerList (GET /containers/json)
  async listServices(filter: ServiceFilter = {}): Promise<ServiceInstance[]> {
    const labels: string[] = [`${LABEL_KEYS.managedBy}=${MANAGED_BY_VALUE}`];
    if (filter.composite) labels.push(`${LABEL_KEYS.composite}=${filter.composite}`);
    if (filter.service) labels.push(`${LABEL_KEYS.service}=${filter.service}`);
    const filters = JSON.stringify({ label: labels });

    const res = await this.client.request("/containers/json", {
      query: { all: filter.includeStopped ?? false, filters },
    });
    const list = await parseJsonOrThrow<ContainerListItem[]>(
      res,
      "backend-unreachable",
      "list containers",
    );
    // /containers/json returns a trimmer shape than /json; for the
    // full ServiceInstance we'd have to inspect each. v1 does that
    // — the list sizes we expect are small (composite-scoped) and
    // the inspect calls are cheap (unix socket, no TLS).
    const out: ServiceInstance[] = [];
    for (const item of list) {
      const ref: ServiceRef = { name: trimContainerName(item.Names[0] ?? "") };
      const full = await this.inspectService(ref);
      if (full) out.push(full);
    }
    return out;
  }

  // swagger: operationId=ImageCreate (POST /images/create)
  async pullImage(ref: ImageRef): Promise<void> {
    const res = await this.client.request("/images/create", {
      method: "POST",
      query: { fromImage: ref.repository, tag: ref.tag },
    });
    await drainNdjson(res, "image-pull-failed", `pull ${ref.repository}:${ref.tag}`, {
      keepLines: false,
    });
  }

  // -----

  /**
   * Confirm the image is available locally OR pull it, then verify
   * the local manifest has a variant for this host. Single combined
   * step so the rarest operation (pull) gets logged once.
   */
  private async ensureImageCompatible(ref: ImageRef): Promise<void> {
    const inspected = await this.inspectImage(ref);
    if (!inspected) {
      await this.pullImage(ref);
      const afterPull = await this.inspectImage(ref);
      if (!afterPull) {
        throw new RuntimeError(
          "image-pull-failed",
          `pull of ${ref.repository}:${ref.tag} succeeded but image not found post-pull`,
        );
      }
      await this.checkPlatform(ref, afterPull);
      return;
    }
    await this.checkPlatform(ref, inspected);
  }

  // swagger: operationId=ImageInspect (GET /images/{name}/json)
  private async inspectImage(ref: ImageRef): Promise<ImageInspectResponse | null> {
    const name = `${ref.repository}:${ref.tag}`;
    const res = await this.client.request(`/images/${encodeURIComponent(name)}/json`);
    if (res.status === 404) return null;
    return await parseJsonOrThrow<ImageInspectResponse>(
      res,
      "backend-unreachable",
      `inspect image ${name}`,
    );
  }

  private async checkPlatform(ref: ImageRef, image: ImageInspectResponse): Promise<void> {
    if (!image.Architecture || !image.Os) return; // older daemons omit
    const imageArch = normalizeArch(image.Architecture);
    const imageOs = normalizeOs(image.Os);
    const { os: hostOs, arch: hostArch } = await this.getDaemonPlatform();
    if (imageArch !== hostArch || imageOs !== hostOs) {
      throw new RuntimeError(
        "platform-mismatch",
        `image ${ref.repository}:${ref.tag} is ${imageOs}/${imageArch}, docker daemon is ${hostOs}/${hostArch}`,
      );
    }
  }

  // swagger: operationId=ContainerCreate (POST /containers/create)
  private async createContainer(spec: ServiceDeployment): Promise<string> {
    const body = translateDeployment(spec, this.resolveSecrets(spec));
    const res = await this.client.request("/containers/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      query: { name: spec.name },
    });
    const parsed = await parseJsonOrThrow<{ Id: string }>(
      res,
      "create-failed",
      `create ${spec.name}`,
    );
    return parsed.Id;
  }

  // swagger: operationId=ContainerStart (POST /containers/{id}/start)
  private async startContainer(id: string): Promise<void> {
    const res = await this.client.request(`/containers/${id}/start`, {
      method: "POST",
    });
    // 204 started, 304 already running — both ok
    if (!res.ok && res.status !== 304) {
      throw await failWith("start-failed", res, `start ${id}`);
    }
  }

  /**
   * Resolve every `spec.secrets[envName].ref` into a literal value
   * via the unified secret resolver so the container sees plain env
   * vars. Docker has no native secret surface at runtime — the
   * translate-time resolution preserves the contract that operator
   * secrets never round-trip through llamactl's config files.
   *
   * A missing secret throws `spec-invalid` so operators see the
   * name of the ref that didn't resolve rather than a cryptic
   * startup crash inside the container.
   */
  private resolveSecrets(spec: ServiceDeployment): Record<string, string> {
    if (!spec.secrets) return {};
    const resolved: Record<string, string> = {};
    for (const [envName, secret] of Object.entries(spec.secrets)) {
      try {
        resolved[envName] = resolveSecret(secret.ref);
      } catch (err) {
        throw new RuntimeError(
          "spec-invalid",
          `failed to resolve secret '${envName}' (ref='${secret.ref}'): ${(err as Error).message}`,
        );
      }
    }
    return resolved;
  }
}

// ---- translation helpers ---------------------------------------------

interface DockerCreateBody {
  Image: string;
  Cmd?: string[];
  Env?: string[];
  Labels?: Record<string, string>;
  ExposedPorts?: Record<string, Record<string, never>>;
  Healthcheck?: DockerHealthcheck;
  HostConfig: {
    Binds?: string[];
    Mounts?: DockerMount[];
    PortBindings?: Record<string, { HostPort?: string }[]>;
    RestartPolicy?: { Name: string };
  };
}

interface DockerHealthcheck {
  Test: string[];
  Interval?: number; // nanoseconds
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
}

interface DockerMount {
  Type: "bind" | "volume";
  Source: string;
  Target: string;
  ReadOnly?: boolean;
}

/** Fill ExposedPorts + PortBindings on the create body from the spec's
 *  port list. Ports without a hostPort get an empty binding so Docker
 *  assigns an ephemeral host port. */
function applyPortBindings(body: DockerCreateBody, ports: PortMapping[]): void {
  body.ExposedPorts = {};
  body.HostConfig.PortBindings = {};
  for (const p of ports) {
    const key = `${String(p.containerPort)}/${p.protocol ?? "tcp"}`;
    body.ExposedPorts[key] = {};
    if (p.hostPort !== undefined) {
      body.HostConfig.PortBindings[key] = [{ HostPort: String(p.hostPort) }];
    } else {
      body.HostConfig.PortBindings[key] = [{}];
    }
  }
}

function translateMounts(volumes: VolumeMount[]): DockerMount[] {
  return volumes.map((v, i) => {
    // ConfigMap is a k8s-only projection — there's no Docker
    // equivalent (Docker has no native key-file materialization at
    // runtime). Reject at translate time with a clear redirect so
    // operators can pick hostPath / name instead.
    if (v.configMap !== undefined) {
      throw new RuntimeError(
        "spec-invalid",
        `volumes[${String(i)}]: configMap mounts require runtime: kubernetes; use hostPath or name for docker`,
      );
    }
    return {
      Type: v.hostPath ? "bind" : "volume",
      Source: v.hostPath ?? v.name ?? "",
      Target: v.containerPath,
      ...(v.readOnly !== undefined ? { ReadOnly: v.readOnly } : {}),
    };
  });
}

function translateHealthcheck(
  hc: NonNullable<ServiceDeployment["healthcheck"]>,
): DockerHealthcheck {
  return {
    Test: hc.test,
    ...(hc.intervalMs !== undefined && { Interval: hc.intervalMs * 1_000_000 }),
    ...(hc.timeoutMs !== undefined && { Timeout: hc.timeoutMs * 1_000_000 }),
    ...(hc.retries !== undefined && { Retries: hc.retries }),
    ...(hc.startPeriodMs !== undefined && { StartPeriod: hc.startPeriodMs * 1_000_000 }),
  };
}

function translateDeployment(
  spec: ServiceDeployment,
  resolvedSecrets: Record<string, string>,
): DockerCreateBody {
  const body: DockerCreateBody = {
    Image: `${spec.image.repository}:${spec.image.tag}`,
    Labels: {
      [LABEL_KEYS.managedBy]: MANAGED_BY_VALUE,
      [LABEL_KEYS.specHash]: spec.specHash,
      ...(spec.labels ?? {}),
    },
    HostConfig: {},
  };
  if (spec.command) body.Cmd = spec.command;
  // Merge env + resolved secrets — secret values override plain env
  // entries for the same key so a pgvector-style handler can leave
  // POSTGRES_PASSWORD in secrets[] without colliding with an env entry.
  const envEntries: Record<string, string> = {
    ...(spec.env ?? {}),
    ...resolvedSecrets,
  };
  if (Object.keys(envEntries).length > 0) {
    body.Env = Object.entries(envEntries).map(([k, v]) => `${k}=${v}`);
  }
  if (spec.ports && spec.ports.length > 0) {
    applyPortBindings(body, spec.ports);
  }
  if (spec.volumes && spec.volumes.length > 0) {
    body.HostConfig.Mounts = translateMounts(spec.volumes);
  }
  if (spec.healthcheck) {
    body.Healthcheck = translateHealthcheck(spec.healthcheck);
  }
  if (spec.restartPolicy) {
    body.HostConfig.RestartPolicy = { Name: spec.restartPolicy };
  }
  return body;
}

interface ContainerInspectResponse {
  Id: string;
  Name: string;
  Created: string;
  State: {
    Running: boolean;
    Health?: { Status: "healthy" | "unhealthy" | "starting" | "none" };
  };
  Config: {
    Labels: Record<string, string> | null;
  };
  NetworkSettings: {
    Ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
  };
}

interface ContainerListItem {
  Id: string;
  Names: string[];
  Labels: Record<string, string>;
}

interface ImageInspectResponse {
  Architecture?: string;
  Os?: string;
}

function toServiceInstance(body: ContainerInspectResponse): ServiceInstance {
  const labels = body.Config.Labels ?? {};
  const specHash = labels[LABEL_KEYS.specHash] ?? null;
  const health = body.State.Health?.Status === "none" ? undefined : body.State.Health?.Status;

  let endpoint: { host: string; port: number } | null = null;
  const ports = body.NetworkSettings.Ports ?? {};
  for (const [, bindings] of Object.entries(ports)) {
    if (!bindings || bindings.length === 0) continue;
    const b = bindings[0];
    if (!b) continue;
    const port = Number.parseInt(b.HostPort, 10);
    if (!Number.isFinite(port)) continue;
    // 0.0.0.0 / :: bindings — route to 127.0.0.1 for local use.
    const host = b.HostIp === "0.0.0.0" || b.HostIp === "::" || !b.HostIp ? "127.0.0.1" : b.HostIp;
    endpoint = { host, port };
    break;
  }

  return {
    ref: { name: trimContainerName(body.Name) },
    running: body.State.Running,
    ...(health !== undefined ? { health } : {}),
    specHash,
    createdAt: body.Created,
    endpoint,
  };
}

function trimContainerName(name: string): string {
  // Docker inspect returns names with a leading '/' (legacy
  // convention from when containers were tree-addressed).
  return name.startsWith("/") ? name.slice(1) : name;
}

function normalizeArch(a: string): string {
  // node 'x64' ↔ docker 'amd64'; docker daemon /info reports 'aarch64'
  // while image manifests use 'arm64'.
  if (a === "x64") return "amd64";
  if (a === "aarch64") return "arm64";
  return a;
}

function normalizeOs(o: string): string {
  // node 'darwin' / 'linux' match docker's values.
  return o;
}

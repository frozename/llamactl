import type { Resources } from "@cell/contract";

import { join } from "node:path";

import type { LinuxBackendProbe, StorageIsolation } from "./types.js";

import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { podmanCreateArgv } from "./paths.js";
import {
  type Inspection,
  probeCapEffReason,
  probeCgroupParentReason,
  probeIdentityReason,
} from "./probe-checks.js";
import { requireProbeCommand } from "./probe-command.js";
import { parseJson, parseProcMap } from "./probe-data.js";
import { type CommandRequest, type CommandResult, podmanFailure } from "./process.js";
import {
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  storageLimitStatus,
  type StorageProber,
} from "./storage-limit.js";
import {
  isDigestImage,
  isSafeId,
  makeWorkspaceDirectory,
  type PodmanInfo,
  probeStaticInspectionReason,
  realPath,
  runtimeUnavailableReason,
  safeLeaseName,
  text,
} from "./validation.js";

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const MANAGEMENT_OUTPUT_MAX_BYTES = 1_048_576;
interface ProbeOptions {
  readonly images: ReadonlySet<string>;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly storageRoot: string;
  readonly runRoot: string;
  readonly idSource: () => string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  readonly dependencyCacheRoot: string;
  readonly storageIsolation: StorageIsolation;
  readonly storageProber: StorageProber;
  readonly cgroupParentSlice: string | undefined;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly probeInfoTimeoutMs: number;
  readonly removeProbeWorkspace: (
    path: string,
  ) => Promise<{ readonly removed: boolean; readonly error?: Error }>;
  readonly remove: (unit: string) => Promise<{ readonly removed: boolean; readonly error?: Error }>;
}
export class LinuxProbe {
  private readonly options: ProbeOptions;
  constructor(options: ProbeOptions) {
    this.options = options;
  }
  async probe(): Promise<LinuxBackendProbe> {
    if (this.options.images.size === 0)
      return { available: false, detail: "no images are allowlisted" };
    try {
      const result = await this.options.run(
        this.options.base(["info", "--format", "json"], {
          outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
          timeoutMs: this.options.probeInfoTimeoutMs,
        }),
      );
      if (result.code !== 0)
        return { available: false, detail: podmanFailure("Podman info", result).message };
      if (result.outputLimitReached)
        return { available: false, detail: "Podman info output truncated" };
      const info = parseJson(result.stdout) as PodmanInfo;
      const runtimeProblem = runtimeUnavailableReason(
        info,
        this.options.storageRoot,
        this.options.runRoot,
      );
      if (runtimeProblem !== undefined) return { available: false, detail: runtimeProblem };
      const storageLimit = await storageLimitStatus(this.options.storageProber, {
        workspaceRoot: this.options.workspaceRoot,
        cacheRoot: this.options.dependencyCacheRoot,
        graphRoot: this.options.storageRoot,
      });
      if (this.options.storageIsolation === "required" && storageLimit === "unenforced")
        return { available: false, detail: STORAGE_ISOLATION_REQUIRED_DETAIL, storageLimit };
      const probeImage = [...this.options.images][0];
      if (!isDigestImage(probeImage)) return { available: false, detail: UNAVAILABLE };
      const probeId = this.options.idSource();
      if (!isSafeId(probeId))
        return { available: false, detail: "Podman probe id source returned an invalid id" };
      const probeResult = await this.probeUnit(probeImage, probeId);
      return probeResult.available ? { ...probeResult, storageLimit } : probeResult;
    } catch (error) {
      const detail = error instanceof Error ? error.message : UNAVAILABLE;
      return { available: false, detail: detail.slice(0, 4096) };
    }
  }

  private async probeUnit(image: string, probeId: string): Promise<LinuxBackendProbe> {
    const leaseId = `probe-${probeId}`;
    const unit = safeLeaseName(leaseId);
    const workspace = join(this.options.workspaceRoot, leaseId);
    const limits: Resources = {
      memGiB: 1,
      cpuPct: 100,
      pids: 32,
      timeoutS: 5,
      outputMaxBytes: 4096,
    };
    await makeWorkspaceDirectory(workspace);
    const created = await this.options.run(
      this.options.base(
        podmanCreateArgv({
          container: unit,
          image,
          workspace,
          limits,
          dependencies: this.options.dependencyRoot,
          cgroupParent: this.options.cgroupParentSlice,
        }),
      ),
    );
    if (created.code !== 0) {
      await this.options.removeProbeWorkspace(workspace);
      return {
        available: false,
        detail: podmanFailure("Podman create probe unit", created).message,
      };
    }
    let inspectionProblem: string | undefined;
    let cleanupFailure: Error | undefined;
    try {
      inspectionProblem = await this.inspectProbeUnit(unit, workspace, limits);
    } finally {
      const removedUnit = await this.options.remove(unit);
      const removedWorkspace = await this.options.removeProbeWorkspace(workspace);
      cleanupFailure = removedUnit.error ?? removedWorkspace.error;
      if (!removedUnit.removed || !removedWorkspace.removed)
        inspectionProblem ??= cleanupFailure?.message ?? "Podman probe cleanup failed";
    }
    return inspectionProblem === undefined
      ? { available: true, detail: "rootless Podman with cgroup v2" }
      : { available: false, detail: inspectionProblem.slice(0, 4096) };
  }

  private async inspectProbeUnit(
    unit: string,
    workspace: string,
    limits: Resources,
  ): Promise<string | undefined> {
    const started = await this.options.run(this.options.base(["start", unit]));
    requireProbeCommand("Podman start probe unit", started);
    const inspected = await this.options.run(
      this.options.base(["inspect", unit], { outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES }),
    );
    requireProbeCommand(
      "Podman inspect probe unit",
      inspected,
      "Podman inspect probe unit output truncated",
    );
    const values = parseJson(inspected.stdout) as Inspection[];
    const identity = this.options.identityProvider();
    const staticProblem = probeStaticInspectionReason(
      values,
      limits,
      await realPath(workspace),
      await realPath(this.options.dependencyRoot),
    );
    if (staticProblem !== undefined) return staticProblem;
    const initProblem = await this.probeInitReason(unit);
    if (initProblem !== undefined) return initProblem;
    const stdinProblem = await this.probeExecWrapper(unit);
    if (stdinProblem !== undefined) return stdinProblem;
    const cgroupProblem = await this.probeCgroupParent(unit);
    if (cgroupProblem !== undefined) return cgroupProblem;
    const uidCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/uid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe UID map", uidCheck, "Podman probe UID map output truncated");
    const gidCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/gid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe GID map", gidCheck, "Podman probe GID map output truncated");
    const capsCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/status"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe capabilities",
      capsCheck,
      "Podman probe capabilities output truncated",
    );
    const uidMap = parseProcMap(text(uidCheck.stdout));
    const gidMap = parseProcMap(text(gidCheck.stdout));
    const capEff = /^CapEff:\s*([0-9a-f]+)$/m.exec(text(capsCheck.stdout))?.[1];
    const identityProblem = probeIdentityReason(
      identity,
      this.options.serviceUid,
      this.options.serviceGid,
      uidMap,
      gidMap,
    );
    if (identityProblem !== undefined) return identityProblem;
    return probeCapEffReason(capEff);
  }

  private async probeCgroupParent(unit: string): Promise<string | undefined> {
    if (this.options.cgroupParentSlice === undefined) return undefined;
    const cgroupCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/cgroup"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe cgroup", cgroupCheck, "Podman probe cgroup output truncated");
    return probeCgroupParentReason(text(cgroupCheck.stdout), this.options.cgroupParentSlice);
  }

  private async probeExecWrapper(unit: string): Promise<string | undefined> {
    const stdinProbe = await this.options.run(
      this.options.base(
        [
          "exec",
          "--interactive",
          "--user=1000:1000",
          unit,
          "setsid",
          "/bin/sh",
          "-c",
          EXEC_WRAPPER,
          "cell-exec",
          "cell-probe-stdin",
          "/bin/sh",
          "-c",
          "command -v cat >/dev/null && command -v sleep >/dev/null && exec /bin/cat",
        ],
        { stdin: new TextEncoder().encode("probe stdin\nsecond line\n") },
      ),
    );
    if (stdinProbe.code !== 0)
      return "Podman probe exec wrapper requires mktemp, mkfifo, cat, and sleep";
    if (text(stdinProbe.stdout) !== "probe stdin\nsecond line\n")
      return "Podman probe exec wrapper did not preserve stdin";
    return undefined;
  }

  private async probeInitReason(unit: string): Promise<string | undefined> {
    const initCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/1/comm"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    if (initCheck.code !== 0)
      return `Podman --init is unavailable: ${podmanFailure("Podman init probe", initCheck).message}`;
    if (initCheck.outputLimitReached) throw new Error("Podman init probe output truncated");
    // Podman bind-mounts its init (catatonit) as /run/podman-init, so PID 1 reports either name.
    const initName = text(initCheck.stdout).trim();
    if (initName !== "podman-init" && initName !== "catatonit")
      return `Podman --init probe expected podman-init or catatonit as PID 1, observed ${initName.slice(0, 120) || "empty output"}`;
    return undefined;
  }
}

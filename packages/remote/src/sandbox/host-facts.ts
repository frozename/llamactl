import { arch, availableParallelism, loadavg, platform } from "node:os";

import type { SandboxOffer } from "./service.js";

export type HostReport = Pick<SandboxOffer, "os" | "arch" | "cpuCount" | "host" | "guard">;

export interface HostFacts {
  gateInputs(): unknown;
  hostReport(): HostReport;
}

export const unmeasuredHostFacts: HostFacts = {
  // D30 supplies real measurements. An unmeasured host cannot grant a lease.
  gateInputs: () => undefined,
  hostReport: () => ({
    os: platform() as HostReport["os"],
    arch: arch(),
    cpuCount: availableParallelism(),
    host: {
      load1: loadavg()[0] ?? 0,
      swapPct: 100,
      swapTrend: "steady",
      freeDiskGiB: 0,
      freeInodesPct: 0,
    },
    guard: { state: "closed", probes: [] },
  }),
};

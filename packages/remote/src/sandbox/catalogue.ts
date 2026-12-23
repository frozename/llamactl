import type { SandboxOffer } from "./service.js";

// DEC-3's four-slot baseline. The operator confirms these values at D45 or D48.
export const sandboxClasses: SandboxOffer["classes"] = [
  {
    id: "check-standard",
    kind: "check",
    flavours: ["linux-container"],
    limits: { memGiB: 6, cpuPct: 100, pids: 1024, timeoutS: 900, outputMaxBytes: 16777216 },
    maxTtlS: 900,
    network: { runtime: "none", prepare: "registry" },
  },
];

export const sandboxFlavours: { flavour: SandboxOffer["flavours"][number]; bun: string[] }[] = [
  { flavour: "linux-container", bun: ["1.4.3"] },
];

import { posix } from "node:path";
import { z } from "zod";

const cleanPath = z.string().refine(
  (path) =>
    path === "/" ||
    (path.startsWith("/") &&
      !path.includes("\0") &&
      !path.includes(":") &&
      !path.includes(",") &&
      path
        .slice(1)
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== "..")),
  "Expected a clean absolute path",
);

const nonnegative = z.number().nonnegative();
const nonnegativeInteger = z.number().int().nonnegative();
const positiveInteger = z.number().int().positive();
const percent = nonnegative.max(100);
const ratio = z.number().gt(0).max(1);
const identity = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/);

function isPublicHttpUrl(value: string): boolean {
  if (/[\s\\?#]/.test(value) || !/^https?:\/\/[^/]+/i.test(value)) return false;
  const authority = value.split("/")[2];
  return authority?.includes("@") === false && URL.parse(value) !== null;
}

function isLoopbackHttpUrl(value: string): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:\/|$)/i.test(value);
}

const registryUrl = z
  .string()
  .refine(
    (value) => isPublicHttpUrl(value) && (/^https:/i.test(value) || isLoopbackHttpUrl(value)),
    "Expected an HTTPS or loopback HTTP registry URL without credentials, query or fragment",
  );

const podman = z.strictObject({
  path: cleanPath.default("/usr/bin/podman"),
  home: cleanPath.optional(),
  configHome: cleanPath.optional(),
  containersConfig: cleanPath.optional(),
});

const probe = z.strictObject({
  tokens: positiveInteger.max(256).default(32),
  url: z
    .string()
    .refine(
      (value) => isPublicHttpUrl(value) && isLoopbackHttpUrl(value),
      "Expected a loopback HTTP probe URL without credentials, query or fragment",
    )
    .default("http://127.0.0.1:8080"),
  // A secret reference for the engine's API key, sent as a bearer token.
  apiKeyRef: z.string().min(1).max(1024).optional(),
});

const guard = z
  .strictObject({
    windowS: positiveInteger.default(60),
    openAtOrAbove: ratio.default(0.92),
    closedBelow: ratio.default(0.85),
    preemptAfterS: positiveInteger.default(120),
    probe: probe.prefault({}),
    // Decode sources are workload names and the probe's decode-probe.
    minDecodeTps: z
      .record(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/), z.number().positive())
      .optional(),
  })
  .refine(({ closedBelow, openAtOrAbove }) => closedBelow < openAtOrAbove, {
    message: "The closed threshold must be below the open threshold",
    path: ["closedBelow"],
  });

const workspaceRetention = z
  .strictObject({
    retainS: nonnegativeInteger.default(86400),
    minRetainS: nonnegativeInteger.default(600),
  })
  .refine(({ minRetainS, retainS }) => minRetainS <= retainS, {
    message: "Minimum retention must be at most the retention period",
    path: ["minRetainS"],
  });

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const clients = z
  .array(
    z.strictObject({
      id: identity,
      tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
      priorityCap: nonnegativeInteger.max(3).default(0),
      maintenance: z.boolean().default(false),
    }),
  )
  .min(1)
  .refine((entries) => unique(entries.map(({ id }) => id)), "Client IDs must be unique")
  .refine(
    (entries) => unique(entries.map(({ tokenHash }) => tokenHash)),
    "Client hashes must be unique",
  );

const controlKeys = z
  .array(
    z.strictObject({
      issuer: z.string().min(1).max(256),
      keyId: z.string().min(1).max(128),
      algorithm: z.enum([
        "EdDSA",
        "ES256",
        "ES384",
        "ES512",
        "PS256",
        "PS384",
        "PS512",
        "RS256",
        "RS384",
        "RS512",
      ]),
      publicKeyFile: cleanPath,
      clients: z.array(identity).min(1),
      nodes: z.array(z.string().min(1)).min(1),
    }),
  )
  .refine(
    (keys) => unique(keys.map(({ issuer, keyId }) => JSON.stringify([issuer, keyId]))),
    "Issuer and key ID pairs must be unique",
  );

function isDataPlaneHost(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) {
    return z.ipv6().safeParse(host.slice(1, -1)).success;
  }
  return host
    .split(".")
    .every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

const dataPlane = z
  .array(
    z.strictObject({
      flavour: z.literal("linux-container"),
      host: z
        .string()
        .max(253)
        .refine(isDataPlaneHost, "Expected a DNS name or bracketed IPv6 address"),
      port: positiveInteger.max(65535),
      user: identity,
      hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/),
    }),
  )
  .min(1)
  .refine(
    (entries) => unique(entries.map(({ flavour }) => flavour)),
    "Data plane flavours must be unique",
  );

const requiredWhenEnabled = z.strictObject({
  cellRoot: cleanPath,
  imageAllowlist: z
    .array(z.string().regex(/^[^-].*@sha256:[a-f0-9]{64}$/))
    .min(1)
    .refine(unique, "Image allowlist entries must be unique"),
  leaseDatabasePath: cleanPath,
  execTokenKeyFile: cleanPath,
  pool: z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    slots: nonnegativeInteger,
    memGiB: nonnegative,
    cpuQuotaPct: nonnegativeInteger,
  }),
  admission: z.strictObject({
    hostMemoryReserveGiB: nonnegative,
    maxLoad1: nonnegative,
    maxSwapPct: percent,
    activeLeaseLimit: nonnegativeInteger,
    minDiskGiB: nonnegative.optional(),
    minInodesPct: percent.optional(),
    requireAc: z.boolean().optional(),
    maxThermal: z.enum(["nominal", "fair", "serious", "critical"]).optional(),
  }),
  clients,
  dataPlane,
});

const optionalFields = {
  nodeId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
    .optional(),
  workspaceRoot: cleanPath.optional(),
  dependencyCacheRoot: cleanPath.optional(),
  dependencyRoot: cleanPath.optional(),
  dependencyFetchControlRoot: cleanPath
    .refine(
      (path) => new TextEncoder().encode(path).length <= 64,
      "Expected a path of at most 64 bytes",
    )
    .optional(),
  podman: podman.prefault({}),
  cgroupParent: z
    .string()
    .regex(/^[A-Za-z0-9_-]+\.slice$/)
    .optional(),
  envAllowlist: z
    .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
    .refine(unique, "Environment allowlist entries must be unique")
    .default([]),
  helperEntry: z.strictObject({ executable: cleanPath, script: cleanPath.optional() }).optional(),
  registry: z
    .strictObject({
      default: registryUrl,
      scopes: z.record(z.string().regex(/^@[a-z0-9][a-z0-9._-]*$/), registryUrl).optional(),
    })
    .optional(),
  guard: guard.prefault({}),
  workspaceRetention: workspaceRetention.prefault({}),
  controlKeys: controlKeys.default([]),
  repoAllowlist: z
    .array(
      z
        .string()
        .max(256)
        .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/),
    )
    .refine(unique, "Repository allowlist entries must be unique")
    .default([]),
};

const SandboxBlockSchema = z.discriminatedUnion("enabled", [
  z.strictObject({
    enabled: z.literal(false).default(false),
    ...requiredWhenEnabled.partial().shape,
    ...optionalFields,
  }),
  z.strictObject({ enabled: z.literal(true), ...requiredWhenEnabled.shape, ...optionalFields }),
]);
type SandboxBlock = z.output<typeof SandboxBlockSchema>;

interface ResolvedPaths {
  workspaceRoot: string;
  dependencyCacheRoot: string;
  dependencyRoot: string;
  podman: Record<keyof z.output<typeof podman>, string>;
}

function resolvePaths(cellRoot: string, block: SandboxBlock): ResolvedPaths {
  return {
    workspaceRoot: block.workspaceRoot ?? posix.join(cellRoot, "workspaces"),
    dependencyCacheRoot: block.dependencyCacheRoot ?? posix.join(cellRoot, "dependency-cache"),
    dependencyRoot: block.dependencyRoot ?? posix.join(cellRoot, "dependencies"),
    podman: {
      path: block.podman.path,
      home: block.podman.home ?? posix.join(cellRoot, "podman/home"),
      configHome: block.podman.configHome ?? posix.join(cellRoot, "podman/config"),
      containersConfig:
        block.podman.containersConfig ?? posix.join(cellRoot, "podman/containers.conf"),
    },
  };
}

function isBeneath(path: string, root: string): boolean {
  return path !== root && path.startsWith(root === "/" ? "/" : `${root}/`);
}

function overlaps(path: string, other: string | undefined): boolean {
  return (
    other !== undefined && (path === other || isBeneath(path, other) || isBeneath(other, path))
  );
}

function validatePaths(block: SandboxBlock, ctx: z.RefinementCtx): void {
  const { cellRoot } = block;
  if (cellRoot === "/") {
    ctx.addIssue({
      code: "custom",
      message: "The cell root must not be the filesystem root",
      path: ["cellRoot"],
    });
  }
  const resolved = cellRoot === undefined ? undefined : resolvePaths(cellRoot, block);
  if (cellRoot !== undefined && resolved !== undefined) {
    const confined = [
      resolved.workspaceRoot,
      resolved.dependencyCacheRoot,
      resolved.podman.home,
      resolved.podman.configHome,
      resolved.podman.containersConfig,
    ];
    if (!confined.every((path) => isBeneath(path, cellRoot))) {
      ctx.addIssue({
        code: "custom",
        message: "Workspace, dependency cache and Podman state paths must be beneath cellRoot",
      });
    }
  }
  const { workspaceRoot, dependencyCacheRoot, dependencyRoot } = resolved ?? block;
  if (
    dependencyCacheRoot !== undefined &&
    (overlaps(dependencyCacheRoot, workspaceRoot) || overlaps(dependencyCacheRoot, dependencyRoot))
  ) {
    ctx.addIssue({
      code: "custom",
      message: "The dependency cache must be separate from workspaces and dependencies",
      path: ["dependencyCacheRoot"],
    });
  }
  if (dependencyRoot !== undefined && overlaps(dependencyRoot, workspaceRoot)) {
    ctx.addIssue({
      code: "custom",
      message: "Dependencies must be separate from workspaces",
      path: ["dependencyRoot"],
    });
  }
  const roots = [workspaceRoot, dependencyCacheRoot, dependencyRoot];
  const protectedPaths = [
    block.execTokenKeyFile,
    block.leaseDatabasePath,
    ...block.controlKeys.map(({ publicKeyFile }) => publicKeyFile),
    block.helperEntry?.executable,
    block.helperEntry?.script,
  ];
  if (
    roots.some((root) => root !== undefined && protectedPaths.some((path) => overlaps(root, path)))
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Key, lease database and helper paths must be separate from all sandbox data roots",
    });
  }
}

export const SandboxConfigSchema = SandboxBlockSchema.superRefine((block, ctx) => {
  validatePaths(block, ctx);
  const ids = new Set(block.clients?.map(({ id }) => id));
  if (block.controlKeys.some((key) => key.clients.some((id) => !ids.has(id)))) {
    ctx.addIssue({
      code: "custom",
      message: "Control keys must refer to declared sandbox clients",
      path: ["controlKeys"],
    });
  }
});

type EnabledBlock = Extract<SandboxBlock, { enabled: true }>;
export type SandboxSettings =
  | { enabled: false }
  | (Omit<EnabledBlock, keyof ResolvedPaths> & ResolvedPaths);

export function resolveSandboxBlock(
  block: unknown,
  otherHashes: readonly string[],
): { settings: SandboxSettings; warning?: string } {
  if (block === undefined) return { settings: { enabled: false } };
  const parsed = SandboxConfigSchema.safeParse(block);
  if (!parsed.success) {
    // Schema diagnostics can include unknown keys or input-derived record paths.
    return { settings: { enabled: false }, warning: "the sandbox configuration is invalid" };
  }
  const hashes = new Set(otherHashes);
  if (parsed.data.clients?.some(({ tokenHash }) => hashes.has(tokenHash)) === true) {
    return {
      settings: { enabled: false },
      warning: "a sandbox client token hash is also another credential",
    };
  }
  if (!parsed.data.enabled) return { settings: { enabled: false } };
  // The node verifies only its in-memory bridge key, so a configured external issuer would be
  // silently ignored. Fail closed until external issuers are wired into the verifier.
  if (parsed.data.controlKeys.length > 0) {
    return {
      settings: { enabled: false },
      warning: "controlKeys are not supported; remove them to enable the sandbox",
    };
  }
  return { settings: { ...parsed.data, ...resolvePaths(parsed.data.cellRoot, parsed.data) } };
}

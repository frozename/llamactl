import { createHash } from "node:crypto";

import { type ObjectKeyOrder, parseLockfileJson, parseManifestJson } from "./lockfile-json.js";
import {
  hasAllowedTupleMetadata,
  hasCaseCollision,
  isExactSemVer,
  isPackageComponent,
  isPackageName,
  readCatalogs,
  readLockedOverrides,
  validateLockedWorkspace,
  validateManifestCatalogs,
  validateManifestOverrides,
  validateWorkspaceManifest,
} from "./lockfile-specs.js";
import { isDeclaredMember, parseMemberPatterns } from "./members.js";
import { isPatchMap, type PatchLimits, readPatchMap, validatePatches } from "./patches.js";
import {
  type DependencyInputs,
  isRecord,
  PrepareInputError,
  type ValidatedInputs,
} from "./types.js";

export interface LockfileCandidates {
  readonly text?: Uint8Array;
  readonly binary?: Uint8Array;
}

export interface DependencyInputLimits extends PatchLimits {
  readonly lockfileBytes: number;
  readonly manifestBytes: number;
  readonly memberCount: number;
}

export const DEFAULT_DEPENDENCY_INPUT_LIMITS: Readonly<DependencyInputLimits> = Object.freeze({
  lockfileBytes: 32 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  memberCount: 512,
  patchFileBytes: 1024 * 1024,
  patchTotalBytes: 8 * 1024 * 1024,
});

export function selectLockfile(
  { text, binary }: LockfileCandidates,
  digest: string,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
): ValidatedInputs["lockfile"] {
  const bytes = text ?? binary;
  if (bytes === undefined) throw new PrepareInputError("Lockfile is missing");
  checkLockfileSize(bytes, maxBytes);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new PrepareInputError("Lockfile digest does not match");
  }
  if (text === undefined) throw new PrepareInputError("binary lockfile unsupported");
  return { name: "bun.lock", bytes: text };
}

interface BunLock extends Readonly<Record<string, unknown>> {
  readonly lockfileVersion: 1 | 2;
  readonly configVersion: 0 | 1;
  readonly workspaces: Readonly<Record<string, unknown>>;
  readonly packages: Readonly<Record<string, unknown>>;
}

const allowedKeys = new Set([
  "lockfileVersion",
  "configVersion",
  "workspaces",
  "packages",
  "overrides",
  "catalog",
  "catalogs",
  "patchedDependencies",
  "trustedDependencies",
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseBytes<T>(bytes: Uint8Array, message: string, parse: (text: string) => T): T {
  try {
    return parse(decoder.decode(bytes));
  } catch {
    throw new PrepareInputError(message);
  }
}

function checkLockfileSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Lockfile exceeds size limit");
}

function validateLockfileKeys(lock: Record<string, unknown>): void {
  if (Object.hasOwn(lock, "resolutions"))
    throw new PrepareInputError("Disallowed dependency policy");
  if (Object.keys(lock).some((key) => !allowedKeys.has(key))) {
    throw new PrepareInputError("Unsupported Bun lockfile key");
  }
  if (!isPatchMap(lock["patchedDependencies"]))
    throw new PrepareInputError("Invalid patched dependencies map");
}

export function parseBunLock(
  bytes: Uint8Array,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
): BunLock {
  checkLockfileSize(bytes, maxBytes);
  const {
    value: lock,
    versionToken,
    configToken,
  } = parseBytes(bytes, "Invalid Bun lockfile", parseLockfileJson);
  if (!isRecord(lock)) throw new PrepareInputError("Invalid Bun lockfile");
  const { lockfileVersion, configVersion = 0, workspaces, packages } = lock;
  // Bun 1.4.3 writes v2 with the same workspace, package and config shapes checked here as v1.
  if (
    (lockfileVersion !== 1 && lockfileVersion !== 2) ||
    versionToken !== String(lockfileVersion)
  ) {
    throw new PrepareInputError("Unsupported Bun lockfile version");
  }
  if (
    (configVersion !== 0 && configVersion !== 1) ||
    (configToken !== undefined && configToken !== String(configVersion))
  ) {
    throw new PrepareInputError("Unsupported Bun config version");
  }
  validateLockfileKeys(lock);
  if (!isRecord(workspaces) || !isRecord(packages))
    throw new PrepareInputError("Invalid Bun lockfile");
  return { ...lock, lockfileVersion, configVersion, workspaces, packages };
}

// Use SHA-512 for ADR 0007's artifact verification because SHA-1 is not collision resistant.
const sha512 = /^sha512-[\dA-Za-z+/]{86}==$/u;

function isPackageKeyPrefix(prefix: string): boolean {
  let waitingForName = false;
  for (const segment of prefix.split("/")) {
    const scoped = segment.startsWith("@");
    if (scoped && waitingForName) return false;
    if (!isPackageComponent(scoped ? segment.slice(1) : segment)) return false;
    waitingForName = scoped;
  }
  return !waitingForName;
}

function matchesPackageKey(key: string, name: string): boolean {
  // npm: aliases are unsupported in sandbox v1, even when the tuple otherwise passes policy.
  if (key === name) return true;
  const suffix = `/${name}`;
  return key.endsWith(suffix) && isPackageKeyPrefix(key.slice(0, -suffix.length));
}

function isAllowedRegistry(
  value: unknown,
  name: string,
  version: string,
  origins: ReadonlySet<string>,
): boolean {
  if (typeof value !== "string") return false;
  if (value === "") return true;
  const url = URL.parse(value);
  const unscopedName = name.slice(name.lastIndexOf("/") + 1);
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    origins.has(url.origin) &&
    value === `${url.origin}/${name}/-/${unscopedName}-${version}.tgz`
  );
}

function isRegistryTuple(
  tuple: readonly unknown[],
  name: string,
  version: string,
  origins: ReadonlySet<string>,
): boolean {
  const [, registry, metadata, integrity] = tuple;
  return (
    tuple.length === 4 &&
    isExactSemVer(version) &&
    isAllowedRegistry(registry, name, version, origins) &&
    isRecord(metadata) &&
    hasAllowedTupleMetadata(metadata) &&
    typeof integrity === "string" &&
    sha512.test(integrity)
  );
}

function isWorkspaceTuple(
  tuple: readonly unknown[],
  path: string,
  name: string,
  workspaces: BunLock["workspaces"],
): boolean {
  const workspace = workspaces[path];
  return (
    tuple.length === 1 &&
    path !== "" &&
    Object.hasOwn(workspaces, path) &&
    isRecord(workspace) &&
    workspace["name"] === name
  );
}

function readPackageTuple(
  key: string,
  value: unknown,
  workspaces: BunLock["workspaces"],
  origins: ReadonlySet<string>,
): { name: string; registryKey?: string } | undefined {
  if (!Array.isArray(value)) return undefined;
  const tuple: readonly unknown[] = value;
  const [resolution] = tuple;
  if (typeof resolution !== "string") return undefined;
  const separator = resolution.indexOf("@", 1);
  if (separator === -1) return undefined;
  const name = resolution.slice(0, separator);
  if (!isPackageName(name) || !matchesPackageKey(key, name)) return undefined;
  const version = resolution.slice(separator + 1);
  if (version.startsWith("workspace:")) {
    return isWorkspaceTuple(tuple, version.slice("workspace:".length), name, workspaces)
      ? { name }
      : undefined;
  }
  return isRegistryTuple(tuple, name, version, origins)
    ? { name, registryKey: resolution }
    : undefined;
}

export function validateLockfilePolicy(
  lock: BunLock,
  members: readonly string[],
  registryOrigins: readonly string[],
): void {
  validateLockedWorkspaces(lock, members);
  validateLockedPackages(lock, registryOrigins);
}

function validateLockedWorkspaces(lock: BunLock, members: readonly string[]): void {
  const memberSet = new Set(members);
  const lockMembers = Object.keys(lock.workspaces).filter((name) => name !== "");
  if (lockMembers.length !== memberSet.size || lockMembers.some((path) => !memberSet.has(path))) {
    throw new PrepareInputError("Lockfile workspace members do not match");
  }
  for (const fields of Object.values(lock.workspaces)) validateLockedWorkspace(fields);
}

function validateLockedPackages(
  lock: BunLock,
  registryOrigins: readonly string[],
): {
  catalogs: ReturnType<typeof readCatalogs>;
  overrides: ReturnType<typeof readLockedOverrides>;
  registryKeys: ReadonlySet<string>;
  patches: ReadonlyMap<string, string>;
} {
  if (hasCaseCollision(Object.keys(lock.packages))) {
    throw new PrepareInputError("Disallowed lockfile package");
  }
  const origins = new Set(registryOrigins);
  const packageNames = new Set<string>();
  const registryKeys = new Set<string>();
  for (const [key, tuple] of Object.entries(lock.packages)) {
    const pkg = readPackageTuple(key, tuple, lock.workspaces, origins);
    if (pkg === undefined) throw new PrepareInputError("Disallowed lockfile package");
    packageNames.add(pkg.name);
    if (pkg.registryKey !== undefined) registryKeys.add(pkg.registryKey);
  }
  return {
    catalogs: readCatalogs(lock),
    overrides: readLockedOverrides(lock, packageNames),
    registryKeys,
    patches: readPatchMap(lock["patchedDependencies"], registryKeys),
  };
}

function checkManifestSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Manifest exceeds size limit");
}

function parseManifest(bytes: Uint8Array): {
  fields: Record<string, unknown>;
  keysOf: ObjectKeyOrder;
} {
  const { value, keysOf } = parseBytes(bytes, "Invalid package.json", parseManifestJson);
  if (!isRecord(value)) throw new PrepareInputError("Invalid package.json");
  return { fields: value, keysOf };
}

function validateMembers(
  members: DependencyInputs["members"],
  patterns: readonly string[],
  limits: DependencyInputLimits,
): DependencyInputs["members"] {
  if (members.length > limits.memberCount)
    throw new PrepareInputError("Too many workspace members");
  const seen = new Set<string>();
  for (const { path, manifest } of members) {
    if (!isDeclaredMember(path, patterns))
      throw new PrepareInputError("Undeclared workspace member");
    if (seen.has(path)) throw new PrepareInputError("Duplicate workspace member");
    seen.add(path);
    checkManifestSize(manifest, limits.manifestBytes);
  }
  return members.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function candidates(selected: DependencyInputs["lockfile"]): LockfileCandidates {
  if (selected === null) return {};
  return selected.name === "bun.lock" ? { text: selected.bytes } : { binary: selected.bytes };
}

export function validateDependencyInputs(
  inputs: DependencyInputs,
  digest: string,
  origins: readonly string[],
  overrides?: Partial<DependencyInputLimits>,
): ValidatedInputs {
  const limits = { ...DEFAULT_DEPENDENCY_INPUT_LIMITS, ...overrides };
  const lockfile = selectLockfile(candidates(inputs.lockfile), digest, limits.lockfileBytes);
  const { rootManifest } = inputs;
  if (rootManifest === null) throw new PrepareInputError("Root package.json is missing");
  checkManifestSize(rootManifest, limits.manifestBytes);
  const { fields: root, keysOf } = parseManifest(rootManifest);
  const members = validateMembers(inputs.members, parseMemberPatterns(root["workspaces"]), limits);
  const lock = parseBunLock(lockfile.bytes, limits.lockfileBytes);
  validateLockedWorkspaces(
    lock,
    members.map(({ path }) => path),
  );
  validateWorkspaceManifest(root, lock.workspaces[""]);
  for (const { path, manifest } of members) {
    const { fields } = parseManifest(manifest);
    if (Object.hasOwn(fields, "patchedDependencies"))
      throw new PrepareInputError("Workspace members cannot declare patched dependencies");
    validateWorkspaceManifest(fields, lock.workspaces[path]);
  }
  const policy = validateLockedPackages(lock, origins);
  validateManifestCatalogs(root, policy.catalogs);
  validateManifestOverrides(root, keysOf, policy.overrides);
  const rootPatches = readPatchMap(root["patchedDependencies"], policy.registryKeys);
  // The typed API requires patches, but older in-process providers omit it.
  const candidate: unknown = inputs.patches;
  const supplied = candidate === undefined ? [] : candidate;
  if (!Array.isArray(supplied)) throw new PrepareInputError("Invalid patch files");
  const patches = validatePatches(rootPatches, policy.patches, supplied, limits);
  return { lockfile, rootManifest, members, patches };
}

import type { ObjectKeyOrder } from "./lockfile-json.js";

import { isRecord, PrepareInputError } from "./types.js";

const dependencyMaps = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const lockedWorkspaceKeys = new Set([
  "name",
  "version",
  "bin",
  "binDir",
  "optionalPeers",
  ...dependencyMaps,
]);
const packageComponent = /^[\w.~-]+$/u;
const versionNumber = /^(?:0|[1-9]\d*)$/u;
const versionIdentifier = /^[\dA-Za-z-]+$/u;
const leadingZero = /^0\d+$/u;
const wildcard = new Set(["x", "X", "*"]);
const workspaceSelector = new Set(["*", "^", "~"]);
const comparator = /^(?:[<>]=?|[=~^])/u;
const catalogSelector = /^[\w.-]*$/u;

export function isPackageComponent(part: string): boolean {
  return (
    !part.startsWith(".") && part.toLowerCase() !== "node_modules" && packageComponent.test(part)
  );
}

export function isPackageName(name: string): boolean {
  if (!name.startsWith("@")) return isPackageComponent(name);
  const parts = name.slice(1).split("/");
  return parts.length === 2 && parts.every(isPackageComponent);
}

function isPrereleaseIdentifier(part: string): boolean {
  return versionIdentifier.test(part) && !leadingZero.test(part);
}

function isVersion(version: string, partial: boolean): boolean {
  const dash = version.indexOf("-");
  const core = (dash === -1 ? version : version.slice(0, dash)).split(".");
  const complete = core.length === 3 && core.every((part) => versionNumber.test(part));
  if (dash !== -1) {
    return (
      complete &&
      version
        .slice(dash + 1)
        .split(".")
        .every(isPrereleaseIdentifier)
    );
  }
  return (
    complete ||
    (partial &&
      core.length <= 3 &&
      core.every((part) => versionNumber.test(part) || wildcard.has(part)))
  );
}

export function isExactSemVer(version: string): boolean {
  return isVersion(version, false);
}

function isComparatorSet(branch: string): boolean {
  const tokens = branch.match(/[^ ]+/gu) ?? [];
  const [first, second, third] = tokens;
  if (first === undefined) return false;
  if (tokens.length === 3 && second === "-" && third !== undefined) {
    return isVersion(first, true) && isVersion(third, true);
  }
  let needsOperand = false;
  for (const token of tokens) {
    const operator = needsOperand ? "" : (comparator.exec(token)?.[0] ?? "");
    if (operator === token) {
      needsOperand = true;
      continue;
    }
    if (!isVersion(token.slice(operator.length), true)) return false;
    needsOperand = false;
  }
  return !needsOperand;
}

function isSemVerRange(spec: string): boolean {
  return spec.split("||").every(isComparatorSet);
}

function isDependencySpec(spec: string): boolean {
  if (spec.startsWith("workspace:")) {
    const selector = spec.slice("workspace:".length);
    return workspaceSelector.has(selector) || isExactSemVer(selector);
  }
  if (spec.startsWith("catalog:")) return catalogSelector.test(spec.slice("catalog:".length));
  return isSemVerRange(spec);
}

export function hasCaseCollision(keys: readonly string[]): boolean {
  return new Set(keys.map((key) => key.toLowerCase())).size !== keys.length;
}

type SpecMap = Readonly<Record<string, string>>;

function isSpecMap(
  value: unknown,
  isAllowed: (spec: string, name: string) => boolean,
): value is SpecMap {
  return (
    isRecord(value) &&
    !hasCaseCollision(Object.keys(value)) &&
    Object.entries(value).every(([name, spec]) => typeof spec === "string" && isAllowed(spec, name))
  );
}

function isRegistryPeerAlias(spec: string): boolean {
  if (!spec.startsWith("npm:")) return false;
  const target = spec.slice("npm:".length);
  const separator = target.indexOf("@", 1);
  return (
    separator !== -1 &&
    isPackageName(target.slice(0, separator)) &&
    isSemVerRange(target.slice(separator + 1))
  );
}

function readOptionalPeers(value: unknown): ReadonlySet<string> | undefined {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const names = new Set<string>();
  for (const name of entries) {
    if (typeof name !== "string" || !isPackageName(name)) return undefined;
    names.add(name);
  }
  return names;
}

function hasAllowedDependencyMaps(
  fields: Record<string, unknown>,
  metadataOptionalPeers?: ReadonlySet<string>,
): boolean {
  return dependencyMaps.every((key) => {
    const value = fields[key];
    return (
      value === undefined ||
      isSpecMap(
        value,
        (spec, name) =>
          isDependencySpec(spec) ||
          (key === "peerDependencies" &&
            metadataOptionalPeers?.has(name) === true &&
            isRegistryPeerAlias(spec)),
      )
    );
  });
}

export function hasAllowedTupleMetadata(fields: Record<string, unknown>): boolean {
  // A tuple's optional peer alias is metadata, never a fetch source.
  const optionalPeers = readOptionalPeers(fields["optionalPeers"]);
  return optionalPeers !== undefined && hasAllowedDependencyMaps(fields, optionalPeers);
}

function validateWorkspaceDependencies(fields: unknown): asserts fields is Record<string, unknown> {
  if (!isRecord(fields) || !hasAllowedDependencyMaps(fields)) {
    throw new PrepareInputError("Disallowed workspace dependencies");
  }
}

export function validateLockedWorkspace(fields: unknown): void {
  validateWorkspaceDependencies(fields);
  if (Object.keys(fields).some((key) => !lockedWorkspaceKeys.has(key))) {
    throw new PrepareInputError("Disallowed lockfile workspace key");
  }
  readLockedOptionalPeers(fields);
}

function readLockedOptionalPeers(workspace: Record<string, unknown>): ReadonlySet<string> {
  const peers = readOptionalPeers(workspace["optionalPeers"]);
  if (peers === undefined) throw new PrepareInputError("Disallowed workspace optional peers");
  return peers;
}

function readManifestOptionalPeers(value: unknown): ReadonlySet<string> {
  const names = new Set<string>();
  if (value === undefined) return names;
  if (!isRecord(value)) throw new PrepareInputError("Disallowed workspace optional peers");
  for (const [name, entry] of Object.entries(value)) {
    if (!isRecord(entry)) throw new PrepareInputError("Disallowed workspace optional peers");
    const optional = entry["optional"];
    if (optional !== undefined && typeof optional !== "boolean") {
      throw new PrepareInputError("Disallowed workspace optional peers");
    }
    if (optional !== true) continue;
    if (!isPackageName(name)) throw new PrepareInputError("Disallowed workspace optional peers");
    names.add(name);
  }
  return names;
}

function manifestPeerDependencies(
  value: unknown,
  optionalPeers: ReadonlySet<string>,
): Record<string, unknown> {
  // Bun supplies a wildcard for an optional peer declared only in peerDependenciesMeta.
  const peers = new Map(isRecord(value) ? Object.entries(value) : []);
  for (const name of optionalPeers) {
    if (!peers.has(name)) peers.set(name, "*");
  }
  return Object.fromEntries(peers);
}

function equalEntries(left: unknown, right: unknown): boolean {
  const entries = isRecord(left) ? Object.entries(left) : [];
  const other = isRecord(right) ? right : {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([key, spec]) => Object.hasOwn(other, key) && other[key] === spec)
  );
}

export function validateWorkspaceManifest(
  manifest: Record<string, unknown>,
  workspace: unknown,
): void {
  validateWorkspaceDependencies(manifest);
  const name = manifest["name"];
  const optionalPeers = readManifestOptionalPeers(manifest["peerDependenciesMeta"]);
  const effectivePeers = manifestPeerDependencies(manifest["peerDependencies"], optionalPeers);
  if (
    !isRecord(workspace) ||
    (name !== undefined && typeof name !== "string") ||
    name !== workspace["name"] ||
    !dependencyMaps.every((key) =>
      equalEntries(key === "peerDependencies" ? effectivePeers : manifest[key], workspace[key]),
    )
  ) {
    throw new PrepareInputError("Manifest and lockfile workspace do not match");
  }
  const lockedPeers = readLockedOptionalPeers(workspace);
  if (
    optionalPeers.size !== lockedPeers.size ||
    [...optionalPeers].some((peer) => !lockedPeers.has(peer))
  ) {
    throw new PrepareInputError("Manifest and lockfile workspace do not match");
  }
}

interface Catalogs {
  readonly catalog: SpecMap;
  readonly named: ReadonlyMap<string, SpecMap>;
}

function readPolicyMap(value: unknown): SpecMap {
  if (value === undefined) return {};
  if (!isSpecMap(value, isSemVerRange)) throw new PrepareInputError("Disallowed dependency policy");
  return value;
}

function readNamedCatalogs(value: unknown): ReadonlyMap<string, SpecMap> {
  if (value === undefined) return new Map();
  if (!isRecord(value)) throw new PrepareInputError("Disallowed dependency policy");
  return new Map(Object.entries(value).map(([name, entries]) => [name, readPolicyMap(entries)]));
}

export function readCatalogs(fields: Record<string, unknown>): Catalogs {
  return {
    catalog: readPolicyMap(fields["catalog"]),
    named: readNamedCatalogs(fields["catalogs"]),
  };
}

function manifestCatalogs(root: Record<string, unknown>): Catalogs {
  const top = readCatalogs(root);
  const workspace = root["workspaces"];
  if (!isRecord(workspace)) return top;
  const nested = readCatalogs(workspace);
  // Bun uses the workspace catalog settings as a group, without merging top-level entries.
  return Object.hasOwn(workspace, "catalog") || Object.hasOwn(workspace, "catalogs") ? nested : top;
}

function canonicalManifestOverrides(entries: SpecMap, keysOf: ObjectKeyOrder): SpecMap {
  const overrides = new Map<string, string>();
  for (const selector of keysOf(entries)) {
    const name = selector.replace(/^(?:\*\*\/)+/u, "");
    const spec = entries[selector];
    if (!isPackageName(name) || spec === undefined) {
      throw new PrepareInputError("Disallowed dependency policy");
    }
    overrides.set(name, spec);
  }
  return Object.fromEntries(overrides);
}

export function readLockedOverrides(
  lock: Record<string, unknown>,
  packageNames: ReadonlySet<string>,
): SpecMap {
  if (Object.hasOwn(lock, "resolutions"))
    throw new PrepareInputError("Disallowed dependency policy");
  const overrides = readPolicyMap(lock["overrides"]);
  if (Object.keys(overrides).some((name) => !packageNames.has(name))) {
    throw new PrepareInputError("Disallowed dependency policy");
  }
  return overrides;
}

export function validateManifestOverrides(
  root: Record<string, unknown>,
  keysOf: ObjectKeyOrder,
  locked: SpecMap,
): void {
  const overrides = readPolicyMap(root["overrides"]);
  const resolutions = readPolicyMap(root["resolutions"]);
  const workspace = root["workspaces"];
  if (isRecord(workspace)) {
    readPolicyMap(workspace["overrides"]);
    readPolicyMap(workspace["resolutions"]);
  }
  // Bun uses top-level overrides (even an empty map) in preference to resolutions.
  const selected = Object.hasOwn(root, "overrides") ? overrides : resolutions;
  if (!equalEntries(canonicalManifestOverrides(selected, keysOf), locked)) {
    throw new PrepareInputError("Manifest and lockfile overrides do not match");
  }
}

export function validateManifestCatalogs(root: Record<string, unknown>, lock: Catalogs): void {
  const { catalog, named } = manifestCatalogs(root);
  if (!equalEntries(catalog, lock.catalog) || named.size !== lock.named.size) {
    throw new PrepareInputError("Manifest and lockfile catalogs do not match");
  }
  for (const [name, entries] of named) {
    if (!lock.named.has(name) || !equalEntries(entries, lock.named.get(name))) {
      throw new PrepareInputError("Manifest and lockfile catalogs do not match");
    }
  }
}

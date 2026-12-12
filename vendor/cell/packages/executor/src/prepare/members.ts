import { isRecord, PrepareInputError } from "./types.js";

export interface MemberDirectory {
  readonly name: string;
  readonly directory: boolean;
  readonly regularManifest: boolean;
}

/** Lists direct children of a confined, no-follow directory. The empty parent is the workspace root. */
export type ListDirectories = (parent: string) => readonly MemberDirectory[];

function isLiteralSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && /^[A-Za-z0-9._@-]+$/u.test(segment);
}

function isVisibleSegment(segment: string): boolean {
  return (
    isLiteralSegment(segment) &&
    !segment.startsWith(".") &&
    segment.toLowerCase() !== "node_modules"
  );
}

function patternSegments(pattern: string): string[] {
  const segments = pattern.split("/");
  if (
    !segments.every(
      (part, index) => isLiteralSegment(part) || (part === "*" && index === segments.length - 1),
    )
  ) {
    throw new PrepareInputError("Invalid workspace pattern");
  }
  return segments;
}

export function parseMemberPatterns(workspaces: unknown): string[] {
  if (workspaces === undefined) return [];
  const values = isRecord(workspaces) ? workspacePackages(workspaces) : workspaces;
  if (!Array.isArray(values)) throw new PrepareInputError("Invalid workspaces declaration");
  return values.map((pattern: unknown) => {
    if (typeof pattern !== "string") throw new PrepareInputError("Invalid workspace pattern");
    patternSegments(pattern);
    return pattern;
  });
}

const workspaceKeys = new Set(["packages", "overrides", "resolutions", "catalog", "catalogs"]);

function workspacePackages(workspaces: Record<string, unknown>): unknown {
  if (Object.keys(workspaces).some((key) => !workspaceKeys.has(key))) {
    throw new PrepareInputError("Invalid workspaces declaration");
  }
  return workspaces["packages"];
}

function memberNameMatches(name: string, target: string): boolean {
  return isVisibleSegment(name) && (target === "*" || name === target);
}

export function expandMembers(
  patterns: readonly string[],
  list: ListDirectories,
): ReadonlySet<string> {
  const members = new Set<string>();
  for (const pattern of patterns) {
    const segments = patternSegments(pattern);
    const target = segments.at(-1) ?? "";
    const parents = segments.slice(0, -1);
    if (!parents.every(isVisibleSegment)) continue;
    const parent = parents.join("/");
    for (const entry of list(parent)) {
      if (entry.directory && entry.regularManifest && memberNameMatches(entry.name, target)) {
        members.add([...parents, entry.name].join("/"));
      }
    }
  }
  return members;
}

export function isDeclaredMember(path: string, patterns: readonly string[]): boolean {
  const segments = path.split("/");
  if (!segments.every(isVisibleSegment)) return false;
  const base = segments.slice(0, -1).join("/");
  const glob = base === "" ? "*" : base + "/*";
  return patterns.includes(path) || patterns.includes(glob);
}

import { SyncUnavailable } from "@cell/executor";
import { basename, dirname, isAbsolute, join } from "node:path";

import type { LinuxHelperEntry } from "./types.js";

import { bunVirtualPrefix } from "./helper-protocol.js";

interface HelperStat {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly uid: number;
  readonly mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface HelperFilesystem {
  readonly lstat: (path: string) => HelperStat;
  readonly stat: (path: string) => HelperStat;
  readonly realpath: (path: string) => string;
}

type EntryField = keyof LinuxHelperEntry;
type Identity = readonly [number, number, number, number];

interface ValidatedHelperFile {
  readonly path: string;
  readonly field: EntryField;
  readonly identity: Identity;
}

export class HelperIdentityChanged extends SyncUnavailable {}

function cleanEntryPath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !/[\0:,]/u.test(path) &&
    !path.startsWith(bunVirtualPrefix) &&
    path
      .slice(1)
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function safeOwnerAndMode(info: HelperStat, serviceUid: number): boolean {
  return (info.uid === serviceUid || info.uid === 0) && (info.mode & 0o022) === 0;
}

function inspectPath<T>(path: string, operation: (path: string) => T, error: Error): T {
  try {
    return operation(path);
  } catch {
    throw error;
  }
}

function validateFile(
  path: string,
  serviceUid: number,
  fs: HelperFilesystem,
  label: string,
): HelperStat {
  if (!cleanEntryPath(path)) throw new Error(`${label} must be an absolute clean path`);
  const fileError = new Error(`${label} must be a regular file without symlinks`);
  const file = inspectPath(path, fs.lstat, fileError);
  if (!file.isFile() || file.isSymbolicLink()) throw fileError;
  const canonicalParent = inspectPath(dirname(path), fs.realpath, fileError);
  if (join(canonicalParent, basename(path)) !== path) throw fileError;
  if (!safeOwnerAndMode(file, serviceUid)) throw new Error(`${label} has an unsafe owner or mode`);
  return file;
}

function validateAncestors(
  path: string,
  serviceUid: number,
  fs: HelperFilesystem,
  label: string,
): HelperStat[] {
  const error = new Error(`${label} has an unsafe ancestor directory`);
  const ancestors: HelperStat[] = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = inspectPath(parent, fs.lstat, error);
    if (!info.isDirectory() || !safeOwnerAndMode(info, serviceUid) || (info.mode & 0o1000) !== 0)
      throw error;
    ancestors.push(info);
    if (parent === "/") return ancestors;
  }
}

function accessible(info: HelperStat, bit: number): boolean {
  return (info.mode & (info.uid === 0 ? bit : bit << 6)) !== 0;
}

function identity(info: HelperStat): Identity {
  return [info.dev, info.ino, info.size, info.mtimeMs];
}

export function validateHelperFile(
  path: string,
  field: EntryField,
  serviceUid: number,
  fs: HelperFilesystem,
): ValidatedHelperFile {
  const label = `helperEntry.${field}`;
  const file = validateFile(path, serviceUid, fs, label);
  const ancestors = validateAncestors(path, serviceUid, fs, label);
  if (
    !accessible(file, field === "executable" ? 0o001 : 0o004) ||
    ancestors.some((info) => !accessible(info, 0o001))
  )
    throw new Error(`${label} is not reachable inside the user namespace`);
  return { path, field, identity: identity(file) };
}

export function pinHelperIdentity(
  { path, field, identity: checked }: ValidatedHelperFile,
  stat: HelperFilesystem["stat"],
): () => void {
  const initial = identity(
    inspectPath(
      path,
      stat,
      new Error(`helperEntry.${field} must be a regular file without symlinks`),
    ),
  );
  if (initial.some((value, index) => value !== checked[index]))
    throw new Error(`helperEntry.${field} identity changed during validation`);
  return () => {
    const error = new HelperIdentityChanged("Linux helper entry identity changed");
    const current = identity(inspectPath(path, stat, error));
    if (current.some((value, index) => value !== checked[index])) throw error;
  };
}

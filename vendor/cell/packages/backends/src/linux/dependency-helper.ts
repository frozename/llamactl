import { PrepareInputError, SyncReject } from "@cell/executor";
import { dlopen } from "bun:ffi";
import { rmdir } from "node:fs/promises";
import { exit } from "node:process";

import { collectDependencyInputs, missing, patchPath, record } from "./dependency-inputs.js";
import {
  discardDependencyTree,
  InvalidDependencyTree,
  publishDependencyTree,
  verifyDependencyTree,
} from "./dependency-tree.js";
import { dependencyMemberPath } from "./paths.js";
import { safeVolumeSource } from "./validation.js";
import {
  type Identity,
  linuxWorkspaceFilesystem,
  type WorkspaceFilesystem,
} from "./workspace-fs.js";

export const dependencyExit = {
  ok: 0,
  reject: 3,
  invalidTree: 4,
  absent: 5,
  unavailable: 6,
} as const;

export type DependencyAction = "inputs" | "publish" | "verify" | "discard" | "mountpoints";

interface HelperOptions {
  readonly owner?: Identity;
  readonly syncfs?: boolean;
  readonly argv?: readonly string[];
}

function volumePath(value: string | undefined): string {
  if (value === undefined || value.includes("\0") || !safeVolumeSource(value))
    throw new Error("Invalid dependency helper path");
  return value;
}

function key(value: string | undefined): string {
  if (value === undefined || !/^[0-9a-f]{64}$/u.test(value))
    throw new Error("Invalid dependency cache key");
  return value;
}

function stringList(value: unknown, valid: (item: string) => boolean): string[] {
  if (!Array.isArray(value)) throw new Error("Invalid dependency helper list");
  return value.map((item: unknown) => {
    if (typeof item !== "string" || !valid(item)) throw new Error("Invalid dependency helper list");
    return item;
  });
}

function preparedInput(path: string): boolean {
  return (
    path === "bun.lock" ||
    path === "package.json" ||
    patchPath(path) ||
    (path.endsWith("/package.json") && dependencyMemberPath(path))
  );
}

function syncFilesystem(fd: number): void {
  const libc = dlopen("libc.so.6", { syncfs: { args: ["i32"], returns: "i32" } });
  try {
    if (libc.symbols.syncfs(fd) !== 0) throw new Error("Dependency filesystem sync failed");
  } finally {
    libc.close();
  }
}

async function memberMount(
  fs: WorkspaceFilesystem,
  root: number,
  member: string,
  required: boolean,
): Promise<void> {
  let fd = fs.pathParent(root, []);
  try {
    for (const part of member.split("/")) {
      const next = fs.childDirectory(fd, part);
      if (next === undefined) throw new SyncReject();
      fs.closeFd(fd);
      fd = next;
      await assertSameMount(fs, root, fd);
    }
    await updateMountpoint(fs, root, fd, required);
  } catch (error) {
    if (required || !(error instanceof SyncReject)) throw error;
  } finally {
    fs.closeFd(fd);
  }
}

async function assertSameMount(
  fs: WorkspaceFilesystem,
  root: number,
  child: number,
): Promise<void> {
  await fs.assertSameDevice(root, child);
  if ((await fs.mountId(root)) !== (await fs.mountId(child))) throw new SyncReject();
}

async function updateMountpoint(
  fs: WorkspaceFilesystem,
  root: number,
  fd: number,
  required: boolean,
): Promise<void> {
  let modules: number | undefined;
  try {
    modules = fs.childDirectory(fd, "node_modules");
  } catch (error) {
    if (!(error instanceof SyncReject)) throw error;
    if (required) fs.removeEntry(fd, "node_modules");
    return;
  }
  if (modules === undefined) return;
  try {
    await assertSameMount(fs, root, modules);
  } finally {
    fs.closeFd(modules);
  }
  if (required) return;
  // rmdir does not unlink non-directories, even if the name changed after open.
  fs.enterDirectory(fd);
  try {
    await rmdir("node_modules");
  } catch (error) {
    if (!(
      missing(error) ||
      (error instanceof Error &&
        "code" in error &&
        (error.code === "ENOTEMPTY" || error.code === "ENOTDIR"))
    ))
      throw error;
  }
}

async function mountpoints(
  fs: WorkspaceFilesystem,
  workspace: string,
  request: Record<string, unknown>,
): Promise<void> {
  const remove = stringList(request["remove"], dependencyMemberPath);
  const require = stringList(request["require"], dependencyMemberPath);
  const { workspaceFd, parentFd } = fs.openWorkspace(workspace);
  try {
    for (const path of remove) await memberMount(fs, workspaceFd, path, false);
    for (const path of require) await memberMount(fs, workspaceFd, path, true);
  } finally {
    fs.closeFd(workspaceFd);
    fs.closeFd(parentFd);
  }
}

async function requestObject(): Promise<Record<string, unknown>> {
  const request: unknown = await Bun.stdin.json();
  if (!record(request)) throw new Error("Invalid dependency helper request");
  return request;
}

async function dispatch(
  fs: WorkspaceFilesystem,
  action: string | undefined,
  args: string[],
  options: HelperOptions,
): Promise<number> {
  const lengths = new Map([
    ["inputs", 1],
    ["mountpoints", 1],
    ["verify", 1],
    ["discard", 2],
    ["publish", 4],
  ]);
  if (action === undefined || lengths.get(action) !== args.length)
    throw new Error("Invalid dependency helper arguments");
  const path = volumePath(args[0]);
  const owner = options.owner ?? { uid: 0, gid: 0 };
  switch (action) {
    case "inputs":
      await Bun.write(Bun.stdout, await collectDependencyInputs(fs, path));
      break;
    case "publish": {
      const request = await requestObject();
      const plan = {
        inputs: stringList(request["inputs"], preparedInput),
        members: stringList(request["members"], dependencyMemberPath),
      };
      const result = await publishDependencyTree(
        fs,
        path,
        volumePath(args[1]),
        key(args[2]),
        volumePath(args[3]),
        plan,
        owner,
        options.syncfs === false ? (): void => undefined : syncFilesystem,
      );
      await Bun.write(Bun.stdout, JSON.stringify(result));
      break;
    }
    case "verify":
      if (!(await verifyDependencyTree(fs, path, owner))) return dependencyExit.absent;
      break;
    case "discard":
      discardDependencyTree(fs, path, volumePath(args[1]));
      break;
    case "mountpoints":
      await mountpoints(fs, path, await requestObject());
      break;
    default:
      throw new Error("Invalid dependency helper action");
  }
  return dependencyExit.ok;
}

export async function dependencyHelperMain(
  filesystem: () => WorkspaceFilesystem,
  options: HelperOptions = {},
): Promise<void> {
  const [action, ...args] = options.argv ?? Bun.argv.slice(2);
  try {
    exit(await dispatch(filesystem(), action, args, options));
  } catch (error) {
    if (error instanceof PrepareInputError) {
      await Bun.write(Bun.stderr, error.message);
      exit(dependencyExit.reject);
    }
    if (error instanceof InvalidDependencyTree) exit(dependencyExit.invalidTree);
    if (error instanceof SyncReject && action === "mountpoints") exit(dependencyExit.reject);
    exit(dependencyExit.unavailable);
  }
}

if (import.meta.main) await dependencyHelperMain(linuxWorkspaceFilesystem);

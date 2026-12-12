import { SyncReject, SyncUnavailable } from "@cell/executor";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { isSafeId } from "./validation.js";

export const absentTreeExit = 3;
type OnLine = (line: string) => void;
export type TreeCommand = (
  argv: string[],
  onLine?: OnLine,
) => Promise<{ readonly code: number; readonly stdout: string }>;

async function readLines(stream: ReadableStream<Uint8Array>, onLine: OnLine): Promise<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    // The find format contains only ASCII metadata, never entry names.
    const lines = (pending + decoder.decode(chunk)).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }
  if (pending !== "") throw new SyncUnavailable("incomplete workspace measurement");
  return "";
}

export async function runTreeCommand(cmd: string[], onLine?: OnLine): ReturnType<TreeCommand> {
  const child = Bun.spawn({
    cmd,
    // The helper already fchdir'd to the no-follow directory handle.
    cwd: ".",
    env: { LC_ALL: "C" },
    stdin: "ignore",
    stderr: "ignore",
    stdout: "pipe",
  });
  const output =
    onLine === undefined ? new Response(child.stdout).text() : readLines(child.stdout, onLine);
  try {
    const [code, stdout] = await Promise.all([child.exited, output]);
    return { code, stdout };
  } catch (error) {
    child.kill();
    await child.exited;
    throw error;
  }
}

const mountEscape = new Map([
  [" ", "\\040"],
  ["\t", "\\011"],
  ["\n", "\\012"],
  ["\\", "\\134"],
]);

async function assertUnmounted(command: TreeCommand, path: string): Promise<void> {
  const escaped = path.replaceAll(
    /[ \t\n\\]/gu,
    (character) => mountEscape.get(character) ?? character,
  );
  const { code, stdout } = await command(["/bin/cat", "/proc/self/mountinfo"]);
  if (code !== 0 || stdout === "") throw new SyncUnavailable("could not check workspace mounts");
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const target = line.split(" ", 5)[4];
    if (target === undefined) throw new SyncUnavailable("could not check workspace mounts");
    // Device checks miss same-device bind mounts. This guard sees only the
    // podman-unshare mount namespace, so liveness depends on node eligibility
    // and createLease mounting only the lease-id directory.
    if (target === escaped || target.startsWith(`${escaped}/`)) throw new SyncReject();
  }
}

async function measure(command: TreeCommand, leaseId: string): Promise<void> {
  let blocks = 0n;
  let inodes = 0n;
  const hardlinks = new Set<string>();
  const { code } = await command(
    ["/usr/bin/find", "-P", "./" + leaseId, "-xdev", "-printf", "%y %D:%i %n %b\\n"],
    (line) => {
      const [, type, key, links, allocated] = /^([a-z?]) (\d+:\d+) (\d+) (\d+)$/u.exec(line) ?? [];
      if (key === undefined || allocated === undefined)
        throw new SyncUnavailable("invalid workspace measurement");
      inodes++;
      // Count every name but charge shared blocks once. Directory link
      // counts include child directories rather than hardlinks to the entry.
      if (type !== "d" && links !== "1") {
        if (hardlinks.has(key)) return;
        hardlinks.add(key);
      }
      blocks += BigInt(allocated);
    },
  );
  if (code !== 0 || inodes === 0n) throw new SyncUnavailable("could not measure workspace");
  await Bun.write(Bun.stdout, `${String(blocks * 512n)}\t${String(inodes)}\n`);
}

async function remove(command: TreeCommand, leaseId: string): Promise<void> {
  const { code } = await command([
    "/bin/rm",
    "-rf",
    "--one-file-system",
    "--preserve-root=all",
    "--",
    leaseId,
  ]);
  if (code !== 0) throw new SyncUnavailable("could not remove workspace");
}

export async function workspaceTreeAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  parentPath: string,
  action: "measure-tree" | "remove-tree",
  leaseId: string | undefined,
  command: TreeCommand,
): Promise<number> {
  if (leaseId === undefined || !isSafeId(leaseId)) throw new SyncReject();
  const workspaceFd = fs.childDirectory(parentFd, leaseId);
  if (workspaceFd === undefined && action === "measure-tree") return absentTreeExit;
  if (workspaceFd !== undefined) {
    try {
      await fs.assertSameDevice(parentFd, workspaceFd);
      // The parent is node-owned and never mounted into a sandbox. Anchor the tools
      // here so a replaced path ancestor cannot retarget traversal.
      fs.enterDirectory(parentFd);
      await assertUnmounted(command, `${parentPath}/${leaseId}`);
      if (action === "measure-tree") await measure(command, leaseId);
      else await remove(command, leaseId);
    } finally {
      fs.closeFd(workspaceFd);
    }
  }
  // A retry can observe a missing name before the original unlink was synced.
  if (action === "remove-tree") await fs.syncDirectory(parentFd);
  return 0;
}

import type { WorkspaceTreeUsage } from "@cell/executor";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { podmanFailure } from "./process.js";
import { realPath, safeLeaseName, text } from "./validation.js";
import { helperArguments, workspaceMarkerAction } from "./workspace-helper-process.js";
import { absentTreeExit } from "./workspace-tree.js";

export class WorkspaceRemoval {
  private readonly workspaceRoot: string;
  private readonly launcher: HelperLauncher;
  private readonly command: (argv: readonly string[]) => CommandRequest;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly treeTimeoutMs: number;

  constructor(
    workspaceRoot: string,
    launcher: HelperLauncher,
    command: (argv: readonly string[]) => CommandRequest,
    run: (request: CommandRequest) => Promise<CommandResult>,
    treeTimeoutMs = 300_000,
  ) {
    if (!Number.isSafeInteger(treeTimeoutMs) || treeTimeoutMs <= 0)
      throw new Error("workspace GC deadline must be a positive integer");
    this.workspaceRoot = workspaceRoot;
    this.launcher = launcher;
    this.command = command;
    this.run = run;
    this.treeTimeoutMs = treeTimeoutMs;
  }

  private async parent(leaseId: string): Promise<string> {
    safeLeaseName(leaseId);
    return await realPath(this.workspaceRoot);
  }

  private async treeCommand(
    action: "measure-tree" | "remove-tree" | "sweep",
    parent: string,
    leaseId: string,
    timeoutMs: number,
  ): Promise<CommandResult> {
    return await this.run({
      ...this.command(helperArguments(this.launcher, action, parent, leaseId)),
      timeoutMs,
      outputMaxBytes: 4096,
    });
  }

  async measure(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    const parent = await this.parent(leaseId);
    const result = await this.treeCommand("measure-tree", parent, leaseId, this.treeTimeoutMs);
    if (result.timedOut || result.outputLimitReached)
      throw podmanFailure("Podman workspace measurement", result);
    if (result.code === absentTreeExit) return undefined;
    if (result.code !== 0) throw podmanFailure("Podman workspace measurement", result);
    const match = /^(\d+)\t(\d+)\n$/u.exec(text(result.stdout));
    const bytes = Number(match?.[1]);
    const inodes = Number(match?.[2]);
    if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(inodes))
      throw new Error("Invalid Linux workspace measurement");
    return { bytes, inodes };
  }

  async remove(leaseId: string, stageTimeoutMs: number): Promise<void> {
    const parent = await this.parent(leaseId);
    const swept = await this.treeCommand("sweep", parent, leaseId, stageTimeoutMs);
    if (swept.code !== 0 || swept.timedOut || swept.outputLimitReached)
      throw podmanFailure("Podman workspace stage removal", swept);
    await workspaceMarkerAction(
      this.launcher,
      "clear",
      parent,
      leaseId,
      this.command,
      this.run,
      stageTimeoutMs,
    );
    const result = await this.treeCommand("remove-tree", parent, leaseId, this.treeTimeoutMs);
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw podmanFailure("Podman workspace removal", result);
  }
}

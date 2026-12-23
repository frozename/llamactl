import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

type InventorySettings = Pick<Extract<SandboxSettings, { enabled: true }>, "cellRoot" | "podman">;
type InventoryCommand = (
  executable: string,
  args: readonly string[],
  options: { encoding: "utf8"; env: Record<string, string>; timeout: number },
) => Promise<{ stdout: string }>;

const exec = promisify(execFile);

export async function listPodmanContainerNames(
  settings: InventorySettings,
  run: InventoryCommand = exec,
): Promise<readonly string[]> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const runtime = `/run/user/${String(uid)}`;
  const { podman, cellRoot } = settings;
  try {
    const { stdout } = await run(
      podman.path,
      [
        "--root",
        join(cellRoot, "podman", "root"),
        "--runroot",
        `${runtime}/cell-podman`,
        "ps",
        "-a",
        "--format",
        "{{.Names}}",
      ],
      {
        encoding: "utf8",
        env: {
          HOME: podman.home,
          XDG_CONFIG_HOME: podman.configHome,
          CONTAINERS_CONF: podman.containersConfig,
          PATH: "/usr/bin:/bin",
          XDG_RUNTIME_DIR: runtime,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
        },
        timeout: 10000,
      },
    );
    return stdout.split(/\r?\n/);
  } catch (cause) {
    throw new Error("Could not list sandbox containers", { cause });
  }
}

export async function liveLeaseIds(
  platform: string,
  settings: InventorySettings,
  listContainerNames: () => readonly string[] | Promise<readonly string[]> = () =>
    listPodmanContainerNames(settings),
): Promise<ReadonlySet<string>> {
  if (platform !== "linux") return new Set();
  const names = await listContainerNames();
  return new Set(names.flatMap((name) => (name.startsWith("cell-") ? [name.slice(5)] : [])));
}

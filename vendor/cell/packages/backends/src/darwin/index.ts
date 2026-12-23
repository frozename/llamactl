import type { IsolationBackend } from "@cell/executor";

import { pendingBackend } from "../pending.js";

/** _llsbx user plus Seatbelt; a Linux guest VM (Apple container or Lima); a Tart macOS VM. */
export function darwinBackends(): readonly IsolationBackend[] {
  return [
    pendingBackend("darwin-native"),
    pendingBackend("linux-guest"),
    pendingBackend("darwin-vm"),
  ];
}

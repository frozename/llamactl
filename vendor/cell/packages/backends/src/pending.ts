import type { Flavour } from "@cell/contract";
import type { IsolationBackend } from "@cell/executor";

/** A flavour whose backend has not landed yet. It always probes unavailable, so it is never selected. */
export function pendingBackend(flavour: Flavour): IsolationBackend {
  return {
    flavour,
    probe: () =>
      Promise.resolve({ available: false, detail: `${flavour} backend not implemented` }),
  };
}

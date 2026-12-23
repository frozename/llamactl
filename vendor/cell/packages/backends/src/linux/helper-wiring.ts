export interface HelperMains {
  readonly dependency: (argv: readonly string[]) => void | Promise<void>;
  readonly workspace: (argv: readonly string[]) => void | Promise<void>;
}

type DispatchCore = (argv: readonly string[], mains: HelperMains) => Promise<never>;

let installed = false;
let core: DispatchCore | undefined;

export function markHelperDispatchInstalled(): void {
  installed = true;
}

export function isHelperDispatchInstalled(): boolean {
  return installed;
}

// Keep the injectable core reachable from the internal backend entry, not the public subpath.
export function bindHelperDispatchCore(dispatch: DispatchCore): void {
  core = dispatch;
}

export function dispatchCellHelper(argv: readonly string[], mains: HelperMains): Promise<never> {
  if (core === undefined) throw new Error("cell helper dispatch core was not loaded");
  return core(argv, mains);
}

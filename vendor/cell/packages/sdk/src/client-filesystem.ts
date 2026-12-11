export type ClientFileStat = {
  readonly type: "file" | "directory" | "symlink" | "other";
  readonly mode: number;
  readonly mtimeMs: number;
};

/**
 * Embedder-provided filesystem capability. Every path is relative to the supplied absolute root.
 * Confine each operation to that root, without following symlinks in any component, including
 * the root itself. lstat and readlink must not follow the final link either. lstat returns
 * undefined for a missing entry. readFile returns owned, exact bytes of a regular file only.
 * withPrivateFile must create a fresh file with mode 0600 in a private directory under root,
 * keep it available throughout use, and remove it afterwards even when use fails.
 */
export interface ClientFileSystem {
  lstat(root: string, path: string): Promise<ClientFileStat | undefined>;
  readFile(root: string, path: string): Promise<Uint8Array>;
  readlink(root: string, path: string): Promise<string>;
  withPrivateFile<T>(
    root: string,
    contents: Uint8Array,
    use: (path: string) => Promise<T>,
  ): Promise<T>;
}

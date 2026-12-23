import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  sandboxFileSystem as fs,
  readPrivateStateFile,
  requirePrivateStateDirectory,
} from "../src/commands/sandbox-filesystem.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";

let temp: string;
let root: string;
let outside: string;

async function expectRejected(operation: Promise<unknown>): Promise<void> {
  const failure = await operation.catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
}

beforeEach(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), "d34-fs-"));
  root = join(temp, "root");
  outside = join(temp, "outside");
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "payload"), "outside");
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

test("refuses symlinks in roots, root ancestors and intermediate components", async () => {
  const rootLink = join(temp, "root-link");
  symlinkSync(root, rootLink);
  symlinkSync(outside, join(root, "nested-link"));
  await expectRejected(fs.lstat(rootLink, "payload"));
  await expectRejected(fs.readFile(join(rootLink, "nested-link"), "payload"));
  await expectRejected(fs.lstat(root, "nested-link/payload"));
  await expectRejected(fs.readlink(root, "nested-link/payload"));
  await expectRejected(
    fs.withPrivateFile(rootLink, new Uint8Array(), () => Promise.resolve(undefined)),
  );
  for (const path of ["../outside/payload", "./payload", "/etc/hosts", "nested-link//payload"]) {
    await expectRejected(fs.readFile(root, path));
  }
});

test("reports final links without following them and returns owned regular bytes", async () => {
  const bytes = Uint8Array.of(0, 0xff, 0x0a, 0x80);
  writeFileSync(join(root, "payload"), bytes);
  symlinkSync("../outside/payload", join(root, "link"));
  expect(await fs.lstat(root, "missing/file")).toBeUndefined();
  expect(await fs.lstat(root, "link")).toMatchObject({ type: "symlink" });
  expect(await fs.readlink(root, "link")).toBe("../outside/payload");
  await expectRejected(fs.readFile(root, "link"));
  const owned = await fs.readFile(root, "payload");
  expect(owned).toEqual(bytes);
  expect(owned.buffer.byteLength).toBe(bytes.length);
  owned[0] = 99;
  expect(await fs.readFile(root, "payload")).toEqual(bytes);
  await expectRejected(fs.readlink(root, "payload"));
  mkdirSync(join(root, "dir"));
  await expectRejected(fs.readFile(root, "dir"));
});

test("refuses a substituted final file or parent after an earlier stat", async () => {
  const dir = join(root, "tree");
  mkdirSync(dir);
  writeFileSync(join(dir, "payload"), "inside");
  expect(await fs.lstat(root, "tree/payload")).toMatchObject({ type: "file" });
  renameSync(join(dir, "payload"), join(dir, "original"));
  symlinkSync(join(outside, "payload"), join(dir, "payload"));
  await expectRejected(fs.readFile(root, "tree/payload"));
  renameSync(dir, join(root, "original-tree"));
  symlinkSync(outside, dir);
  await expectRejected(fs.readFile(root, "tree/payload"));
  expect(readFileSync(join(outside, "payload"), "utf8")).toBe("outside");
});

test("enforces owner-only state and creates distinct private files across overlapping callbacks", async () => {
  requirePrivateStateDirectory(root);
  writeFileSync(join(root, "state"), "private", { mode: 0o600 });
  expect(Buffer.from(readPrivateStateFile(root, "state")).toString()).toBe("private");
  chmodSync(join(root, "state"), 0o640);
  expect(() => readPrivateStateFile(root, "state")).toThrow();
  chmodSync(root, 0o750);
  expect(() => {
    requirePrivateStateDirectory(root);
  }).toThrow();
  chmodSync(root, 0o700);
  const pending = Promise.withResolvers<string>();
  const proceed = Promise.withResolvers<undefined>();
  const first = fs.withPrivateFile(root, Uint8Array.of(0, 255), async (path) => {
    pending.resolve(path);
    await proceed.promise;
    expect(readFileSync(path)).toEqual(Buffer.from([0, 255]));
    expect(statSync(path).mode & 0o7777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o7777).toBe(0o700);
    expect(statSync(path).uid).toBe(process.getuid?.() ?? -1);
    return path;
  });
  const path = await pending.promise;
  let failedPath = "";
  try {
    const failure = await fs
      .withPrivateFile(root, Uint8Array.of(4), (second) => {
        failedPath = second;
        expect(second).not.toBe(path);
        expect(readFileSync(second)).toEqual(Buffer.from([4]));
        return Promise.reject(new Error("callback failed"));
      })
      .catch((error: unknown) => error);
    expect(failure).toEqual(expect.objectContaining({ message: "callback failed" }));
    expect(existsSync(dirname(failedPath))).toBe(false);
  } finally {
    proceed.resolve(undefined);
    await first;
  }
  expect(existsSync(dirname(path))).toBe(false);
  expect(readdirSync(root)).toEqual(["state"]);
});

test("cleanup follows held descriptors when the state root is replaced during use", async () => {
  const moved = join(temp, "moved");
  const data = Uint8Array.of(4);
  const result = await fs.withPrivateFile(root, data, (path) => {
    expect(readFileSync(path)).toEqual(Buffer.from(data));
    renameSync(root, moved);
    symlinkSync(outside, root);
    return Promise.resolve("done");
  });
  expect(result).toBe("done");
  expect(readdirSync(moved)).toEqual([]);
  expect(readdirSync(outside)).toEqual(["payload"]);
});

test("cleanup removes the original private file and leaves a replacement symlink alone", async () => {
  const moved = join(temp, "moved-private");
  writeFileSync(join(outside, "known_hosts"), "outside fixture");
  const path = await fs.withPrivateFile(root, Uint8Array.of(5), (file) => {
    expect(readFileSync(file)).toEqual(Buffer.from([5]));
    const directory = dirname(file);
    renameSync(directory, moved);
    symlinkSync(outside, directory);
    return Promise.resolve(directory);
  });
  expect(readdirSync(moved)).toEqual([]);
  expect(readFileSync(join(outside, "known_hosts"), "utf8")).toBe("outside fixture");
  expect(await fs.lstat(root, path.slice(root.length + 1))).toMatchObject({ type: "symlink" });
});

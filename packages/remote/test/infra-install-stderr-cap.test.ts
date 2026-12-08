import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installInfraPackage } from "../src/infra/install.js";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const PAYLOAD = new TextEncoder().encode("fake-tarball-contents");
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");
const TARBALL_URL = "https://pkgs.example.com/x.tar.gz";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("installInfraPackage stderr caps", () => {
  let base = "";
  let savedPath: string | undefined;
  let shimDirs: string[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "llamactl-infra-stderr-cap-"));
    savedPath = process.env["PATH"];
    shimDirs = [];
  });

  afterEach(() => {
    if (savedPath === undefined) {
      Reflect.deleteProperty(process.env, "PATH");
    } else {
      process.env["PATH"] = savedPath;
    }
    for (const shimDir of shimDirs) {
      rmSync(shimDir, { recursive: true, force: true });
    }
    rmSync(base, { recursive: true, force: true });
  });

  function installShim(name: string, script: string): void {
    const shimDir = mkdtempSync(join(tmpdir(), "llamactl-infra-stderr-cap-shim-"));
    shimDirs.push(shimDir);
    const shimPath = join(shimDir, name);
    writeFileSync(shimPath, script);
    chmodSync(shimPath, 0o755);
    process.env["PATH"] = `${shimDir}:${savedPath ?? ""}`;
  }

  // Part of #367
  test("retains at most 64 KiB of a failing tar extract's stderr", async () => {
    installShim(
      "tar",
      "#!/bin/sh\nprintf 'FAKE-TAR-DIAG\\n' >&2\nhead -c 2097152 /dev/zero | tr '\\0' 'x' >&2\nexit 3\n",
    );

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: TARBALL_URL,
      sha256: PAYLOAD_SHA,
      base,
      fetcher: () => Promise.resolve(PAYLOAD),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("extract-failed");
    expect(result.error.startsWith("infra extract: tar exited 3: FAKE-TAR-DIAG")).toBe(true);
    expect(result.error.length).toBeLessThanOrEqual(
      "infra extract: tar exited 3: ".length + 64 * 1024,
    );
  });

  // Part of #367
  test("keeps a small tar diagnostic whole", async () => {
    installShim("tar", "#!/bin/sh\nprintf 'FAKE-TAR-DIAG short' >&2\nexit 3\n");

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: TARBALL_URL,
      sha256: PAYLOAD_SHA,
      base,
      fetcher: () => Promise.resolve(PAYLOAD),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("extract-failed");
    expect(result.error).toBe("infra extract: tar exited 3: FAKE-TAR-DIAG short");
  });

  // Part of #367
  test("retains at most 64 KiB of a failing cp's stderr", async () => {
    installShim(
      "cp",
      "#!/bin/sh\nprintf 'FAKE-CP-DIAG\\n' >&2\nhead -c 2097152 /dev/zero | tr '\\0' 'x' >&2\nexit 4\n",
    );

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: TARBALL_URL,
      sha256: PAYLOAD_SHA,
      base,
      fetcher: () => Promise.resolve(PAYLOAD),
      extractor: () => Promise.resolve(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("extract-failed");
    expect(result.error.startsWith("cp exited 4: FAKE-CP-DIAG")).toBe(true);
    expect(result.error.length).toBeLessThanOrEqual("cp exited 4: ".length + 64 * 1024);
  });

  // Part of #367
  test("real tar still extracts a real tarball", async () => {
    const srcDir = join(base, "real-tarball-src");
    mkdirSync(join(srcDir, "bin"), { recursive: true });
    writeFileSync(join(srcDir, "bin", "x"), "v1", "utf8");
    const tgz = join(base, "real.tar.gz");
    const pack = Bun.spawn(["tar", "-czf", tgz, "-C", srcDir, "."], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const packCode = await pack.exited;
    if (packCode !== 0) {
      const err = await new Response(pack.stderr).text();
      throw new Error(`tar pack exited ${String(packCode)}: ${err}`);
    }
    const tarballBytes = new Uint8Array(readFileSync(tgz));

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: TARBALL_URL,
      sha256: sha256(tarballBytes),
      base,
      fetcher: () => Promise.resolve(tarballBytes),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(readFileSync(join(result.versionDir, "bin/x"), "utf8")).toBe("v1");
  });
});

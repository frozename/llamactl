// Edge behaviours in the infra package spec module that infra-spec.test.ts
// does not pin: env-override trimming, sha256 case-insensitivity, the
// "(none)" refusal text, and the name-based sort of listInfraPackageSpecs.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import {
  defaultInfraPackagesDir,
  type InfraPackageSpec,
  listInfraPackageSpecs,
  loadInfraPackageSpec,
  resolveInfraArtifact,
} from "../src/infra/spec.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-infra-edges-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("defaultInfraPackagesDir edge cases", () => {
  test("trims surrounding whitespace from LLAMACTL_INFRA_PACKAGES_DIR", () => {
    expect(defaultInfraPackagesDir({ LLAMACTL_INFRA_PACKAGES_DIR: "  /custom/dir  " })).toBe(
      "/custom/dir",
    );
  });

  test("treats a whitespace-only override as unset and falls back to DEV_STORAGE", () => {
    expect(
      defaultInfraPackagesDir({
        DEV_STORAGE: "/tmp/dev",
        LLAMACTL_INFRA_PACKAGES_DIR: "   ",
      }),
    ).toBe("/tmp/dev/packages");
  });
});

describe("InfraArtifactSchema sha256 case-insensitivity", () => {
  test("accepts uppercase hex sha256 values end to end", () => {
    withTempDir((dir) => {
      mkdirSync(dir, { recursive: true });
      const spec: InfraPackageSpec = {
        name: "upper",
        versions: {
          v1: {
            platforms: {
              "darwin-arm64": { url: "https://x/pkg.tar.gz", sha256: "AB".repeat(32) },
            },
            service: false,
          },
        },
      };
      writeFileSync(join(dir, "upper.yaml"), stringifyYaml(spec), "utf8");
      const loaded = loadInfraPackageSpec("upper", dir);
      const result = resolveInfraArtifact(loaded, "v1", "darwin-arm64");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.artifact.sha256).toBe("AB".repeat(32));
    });
  });
});

describe("resolveInfraArtifact refusal text", () => {
  test("unknown-version message renders (none) when the spec has no versions", () => {
    const spec: InfraPackageSpec = { name: "empty", versions: {} };
    const result = resolveInfraArtifact(spec, "v1", "darwin-arm64");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("unknown-version");
    expect(result.message).toBe("empty: unknown version v1 (available: (none))");
  });
});

describe("listInfraPackageSpecs ordering", () => {
  test("sorts rows by package name, not by filename or directory order", () => {
    withTempDir((dir) => {
      mkdirSync(dir, { recursive: true });
      const specFor = (name: string): InfraPackageSpec => ({ name, versions: {} });
      // Seed so neither insertion order nor filename order matches the
      // sorted-name order — a dropped sort leaks through as a failure.
      writeFileSync(join(dir, "aaa.yaml"), stringifyYaml(specFor("mike-pkg")), "utf8");
      writeFileSync(join(dir, "mmm.yaml"), stringifyYaml(specFor("alpha-pkg")), "utf8");
      writeFileSync(join(dir, "zzz.yaml"), stringifyYaml(specFor("zulu-pkg")), "utf8");
      expect(listInfraPackageSpecs(dir).map((r) => r.name)).toEqual([
        "alpha-pkg",
        "mike-pkg",
        "zulu-pkg",
      ]);
    });
  });
});

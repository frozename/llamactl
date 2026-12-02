// Pins `estimatedBytes` (#335 batch 112): the multimodal mmproj sum, the
// class gate that keeps the sum multimodal-only, the null paths, and the
// hf.ts rules it leans on (LFS-size preference, fetch-failure degradation,
// bare-name tree matching, mmproj sibling selection) as seen through it.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HFModelInfo, HFTreeEntry } from "../src/schemas.js";

import { estimatedBytes } from "../src/discovery.js";
import { modelInfoCacheFile, repoTreeCacheFile } from "../src/hf.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const ENV_KEYS = [
  "LOCAL_AI_RUNTIME_DIR",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_HF_CACHE_TTL_SECONDS",
];

let runtimeDir: string;
let savedEnv: Map<string, string | undefined>;
let fetchCalls: string[];
let stderrChunks: string[];
let realFetch: typeof globalThis.fetch;
let restoreStderr: () => void;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-estbytes-"));
  savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "hf";
  process.env["LOCAL_AI_HF_CACHE_TTL_SECONDS"] = "3600";
  fetchCalls = [];
  stderrChunks = [];
  realFetch = globalThis.fetch;
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  restoreStderr = (): void => {
    stderrSpy.mockRestore();
  };
  // Every case serves HF data from a seeded fresh cache or expects a hard
  // null; a live fetch is always a bug, so make it loud and instant.
  Object.defineProperty(globalThis, "fetch", {
    value: (url: string): Promise<Response> => {
      fetchCalls.push(url);
      return Promise.reject(new Error("network disabled in tests"));
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "fetch", {
    value: realFetch,
    writable: true,
    configurable: true,
  });
  restoreStderr();
  for (const [k, v] of savedEnv) {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  rmSync(runtimeDir, { recursive: true, force: true });
});

function seedTree(repo: string, entries: HFTreeEntry[]): void {
  writeFileSync(repoTreeCacheFile(runtimeDir, repo), JSON.stringify(entries));
}

function seedInfo(repo: string, info: HFModelInfo): void {
  writeFileSync(modelInfoCacheFile(runtimeDir, repo), JSON.stringify(info));
}

function expectNoFetch(): void {
  expect(fetchCalls).toEqual([]);
}

describe("discovery.estimatedBytes", () => {
  test("1. multimodal sums the quant and the mmproj sidecar", async () => {
    const repo = "unsloth/sum-gemma-vision";
    seedTree(repo, [
      { type: "file", path: "model-UD-Q4_K_XL.gguf", lfs: { size: 4_000_000_000 } },
      { type: "file", path: "mmproj-BF16.gguf", lfs: { size: 1_200_000_000 } },
    ]);
    seedInfo(repo, {
      id: repo,
      siblings: [{ rfilename: "model-UD-Q4_K_XL.gguf" }, { rfilename: "mmproj-BF16.gguf" }],
    });
    expect(await estimatedBytes(repo, "model-UD-Q4_K_XL.gguf", "multimodal")).toBe(5_200_000_000);
    expectNoFetch();
  });

  test("2. class gate: general and reasoning never add the mmproj sidecar", async () => {
    const repo = "unsloth/gated-vision";
    seedTree(repo, [
      { type: "file", path: "model.gguf", lfs: { size: 4_000_000_000 } },
      { type: "file", path: "mmproj-BF16.gguf", lfs: { size: 1_200_000_000 } },
    ]);
    seedInfo(repo, { id: repo, siblings: [{ rfilename: "mmproj-BF16.gguf" }] });
    expect(await estimatedBytes(repo, "model.gguf", "general")).toBe(4_000_000_000);
    expect(await estimatedBytes(repo, "model.gguf", "reasoning")).toBe(4_000_000_000);
    expectNoFetch();
  });

  test("3. hf.ts prefers the LFS size over the pointer size and falls back to plain size", async () => {
    const repo = "unsloth/lfs-priority";
    seedTree(repo, [
      { type: "file", path: "pointer.gguf", size: 132, lfs: { size: 3_999_000_000 } },
      { type: "file", path: "plain.gguf", size: 1_234 },
    ]);
    expect(await estimatedBytes(repo, "pointer.gguf", "general")).toBe(3_999_000_000);
    expect(await estimatedBytes(repo, "plain.gguf", "general")).toBe(1_234);
    expectNoFetch();
  });

  test("4. null when the repo tree cannot be resolved (HF disabled, no fetch)", async () => {
    process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "off";
    expect(await estimatedBytes("unsloth/offline-repo", "model.gguf", "multimodal")).toBeNull();
    expectNoFetch();
  });

  test("5a. null when the picked file is absent from the tree, before any info fetch", async () => {
    const repo = "unsloth/missing-file";
    seedTree(repo, [{ type: "file", path: "other.gguf", lfs: { size: 7 } }]);
    expect(await estimatedBytes(repo, "model.gguf", "multimodal")).toBeNull();
    expectNoFetch();
  });

  test("5b. multimodal survives a dead model-info fetch — hf.ts degrades to null, not a throw", async () => {
    const repo = "unsloth/dead-info";
    seedTree(repo, [
      { type: "file", path: "model.gguf", lfs: { size: 2_000_000_000 } },
      { type: "file", path: "mmproj-BF16.gguf", lfs: { size: 500 } },
    ]);
    // No model-info cache: the tree stays cache-served, the info fetch
    // fails, and the estimate silently drops the projector term.
    expect(await estimatedBytes(repo, "model.gguf", "multimodal")).toBe(2_000_000_000);
    expect(fetchCalls).toEqual(["https://huggingface.co/api/models/unsloth%2Fdead-info"]);
  });

  test("6. mmproj listed in info but absent from the tree adds nothing", async () => {
    const repo = "unsloth/ghost-mmproj";
    seedTree(repo, [{ type: "file", path: "model.gguf", lfs: { size: 2_500_000_000 } }]);
    seedInfo(repo, {
      id: repo,
      siblings: [{ rfilename: "model.gguf" }, { rfilename: "mmproj-FP16.gguf" }],
    });
    expect(await estimatedBytes(repo, "model.gguf", "multimodal")).toBe(2_500_000_000);
    expectNoFetch();
  });

  test("7. bare file names match tree paths only via the /<file> suffix; slashed paths are exact", async () => {
    const repo = "unsloth/nested-tree";
    seedTree(repo, [
      { type: "file", path: "nested/decoy-not-model.gguf", size: 111 },
      { type: "file", path: "deep/sub/model.gguf", lfs: { size: 222 } },
    ]);
    expect(await estimatedBytes(repo, "model.gguf", "general")).toBe(222);
    expect(await estimatedBytes(repo, "deep/sub/model.gguf", "general")).toBe(222);
    expect(await estimatedBytes(repo, "sub/model.gguf", "general")).toBeNull();
    expectNoFetch();
  });

  test("8. mmproj pick: first mmproj*.gguf sibling wins, case-insensitively; non-gguf never counts", async () => {
    const repo = "unsloth/mmproj-pick";
    seedTree(repo, [
      { type: "file", path: "model.gguf", lfs: { size: 1_000 } },
      { type: "file", path: "MMPROJ-BF16.gguf", lfs: { size: 100 } },
      { type: "file", path: "vision/mmproj-fp8.gguf", lfs: { size: 10 } },
    ]);
    seedInfo(repo, {
      id: repo,
      siblings: [
        { rfilename: "model.gguf" },
        { rfilename: "mmproj.safetensors" },
        { rfilename: "MMPROJ-BF16.gguf" },
        { rfilename: "vision/mmproj-fp8.gguf" },
      ],
    });
    expect(await estimatedBytes(repo, "model.gguf", "multimodal")).toBe(1_100);

    const textOnly = "unsloth/no-gguf-mmproj";
    seedTree(textOnly, [{ type: "file", path: "model.gguf", lfs: { size: 1_000 } }]);
    seedInfo(textOnly, { id: textOnly, siblings: [{ rfilename: "mmproj.safetensors" }] });
    expect(await estimatedBytes(textOnly, "model.gguf", "multimodal")).toBe(1_000);
    expectNoFetch();
  });
});

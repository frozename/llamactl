import { expect, test } from "bun:test";

import {
  collectEvalProvenance,
  defaultProvenanceReaders,
  type ProvenanceInput,
  type ProvenanceReaders,
} from "../../src/perf/provenance.js";

const R =
  "engine --version reported version 0, the placeholder llama.cpp prints for a build without git metadata";
const DIGEST = "a".repeat(64);

const input: ProvenanceInput = {
  engine: "llamacpp",
  binary_path: "/x/llama-server",
  gguf_path: "/m/x.gguf",
  quant: "Q4_K_M",
  ctx: 4096,
  flags: [],
};

function readersForVersion(version: string): ProvenanceReaders {
  return {
    sha256File: () => DIGEST,
    engineVersion: () => ({ version, commit: null }),
    hostname: () => "h",
  };
}

function defaultReadersFor(stderr: string): ProvenanceReaders {
  return {
    ...defaultProvenanceReaders({
      spawnVersion: () => Promise.resolve({ stdout: "", stderr, exitCode: 0 }),
    }),
    sha256File: () => DIGEST,
  };
}

test("a bare version 0 from the engine reader is recorded unavailable, not as a value", async () => {
  const p = await collectEvalProvenance(input, readersForVersion("0"));

  expect(p.engine_version).toBeNull();
  expect(p.unavailable.engine_version).toBe(R);
  expect(p.engine_commit).toBeNull();
  expect(p.unavailable.engine_commit).toBe("engine --version output reported no commit");
  expect(p.binary_sha256).toBe(DIGEST);

  for (const version of [" 0 ", "0.9.1", "10", "4567", "b9000"]) {
    const guarded = await collectEvalProvenance(input, readersForVersion(version));
    if (version === " 0 ") {
      expect(guarded.engine_version).toBeNull();
      expect(guarded.unavailable.engine_version).toBe(R);
    } else {
      expect(guarded.engine_version).toBe(version);
      expect("engine_version" in guarded.unavailable).toBe(false);
    }
  }
});

test("the default engine reader treats only build number 0 as the placeholder", async () => {
  const readers = defaultReadersFor("version: 0 (unknown)\nbuilt with cc for x86_64-linux-gnu\n");
  const p = await collectEvalProvenance(input, readers);

  expect(p.engine_version).toBeNull();
  expect(p.unavailable.engine_version).toBe(R);
  expect(p.engine_commit).toBeNull();
  expect(p.unavailable.engine_commit).toBe("engine --version output reported no commit");

  const valid = await collectEvalProvenance(input, defaultReadersFor("version: 4567 (unknown)\n"));
  expect(valid.engine_version).toBe("4567");
  expect(valid.unavailable.engine_version).toBeUndefined();
});

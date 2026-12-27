import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import {
  loadSiriusProviders,
  removeSiriusProvider,
  saveSiriusProviders,
  type SiriusProvider,
  upsertSiriusProvider,
} from "../src/config/sirius-providers.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { applyCompositeEntries } from "../src/workload/gateway-catalog/apply.js";
import { readGatewayCatalog, writeGatewayCatalog } from "../src/workload/gateway-catalog/io.js";

/**
 * Sirius reads a provider's `serves` list to know which upstream models
 * it may offer, with their limits and whether they take tools. Every
 * llamactl command that rewrites `sirius-providers.yaml` goes through
 * this schema, so a field it does not know is dropped on the next write.
 */

const SERVED = [
  { id: "model-a", tools: true, contextWindow: 131072, maxOutputTokens: 8192 },
  "model-b",
];

const HOSTED = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers:
  - name: hosted
    kind: openai-compatible
    apiKeyRef: $HOSTED_KEY
    baseUrl: https://api.example.com/v1
    serves:
      - {id: model-a, tools: true, contextWindow: 131072, maxOutputTokens: 8192}
      - model-b
  - name: other
    kind: openai
    apiKeyRef: $OTHER_KEY
`;

function servesOnDisk(path: string): unknown {
  const file = parseYaml(readFileSync(path, "utf8")) as {
    providers: { name: string; serves?: unknown }[];
  };
  return file.providers.find((p) => p.name === "hosted")?.serves;
}

describe("sirius provider serves list", () => {
  let tmp: string;
  let path: string;
  let prev: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sp-serves-"));
    path = join(tmp, "sirius-providers.yaml");
    writeFileSync(path, HOSTED);
    prev = process.env["LLAMACTL_SIRIUS_PROVIDERS"];
    process.env["LLAMACTL_SIRIUS_PROVIDERS"] = path;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env["LLAMACTL_SIRIUS_PROVIDERS"];
    else process.env["LLAMACTL_SIRIUS_PROVIDERS"] = prev;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("loading keeps the list", () => {
    const hosted = loadSiriusProviders(path).find((p) => p.name === "hosted");
    expect(hosted?.serves).toEqual(SERVED);
  });

  test("removing another provider leaves the list on disk", () => {
    saveSiriusProviders(removeSiriusProvider(loadSiriusProviders(path), "other"), path);
    expect(servesOnDisk(path)).toEqual(SERVED);
  });

  test("adding another provider leaves the list on disk", () => {
    const next = upsertSiriusProvider(loadSiriusProviders(path), {
      name: "third",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9000/v1",
    });
    saveSiriusProviders(next, path);
    expect(servesOnDisk(path)).toEqual(SERVED);
  });

  test("a gateway catalog rewrite leaves the list on disk", () => {
    writeGatewayCatalog("sirius", readGatewayCatalog("sirius"));
    expect(servesOnDisk(path)).toEqual(SERVED);
  });

  test("an entry without a list stays without one", () => {
    saveSiriusProviders(loadSiriusProviders(path), path);
    const file = parseYaml(readFileSync(path, "utf8")) as { providers: Record<string, unknown>[] };
    expect(Object.keys(file.providers.find((p) => p["name"] === "other")!)).not.toContain("serves");
  });

  test("a list Sirius would reject is kept as written and does not break the load", () => {
    const odd = HOSTED.replace("- model-b", "- {id: model-b, tool: true}");
    writeFileSync(path, odd);
    const providers = loadSiriusProviders(path);
    expect(providers.map((p) => p.name)).toEqual(["hosted", "other"]);
    saveSiriusProviders(removeSiriusProvider(providers, "other"), path);
    expect(servesOnDisk(path)).toEqual([SERVED[0], { id: "model-b", tool: true }]);
  });

  test("a serves value that is not a list still loads", () => {
    const block = HOSTED.slice(HOSTED.indexOf("    serves:"), HOSTED.indexOf("  - name: other"));
    writeFileSync(path, HOSTED.replace(block, "    serves: model-a\n"));
    saveSiriusProviders(loadSiriusProviders(path), path);
    expect(servesOnDisk(path)).toBe("model-a");
  });

  test("a list added to a composite-owned entry survives that composite's re-apply", () => {
    const derived: SiriusProvider = {
      name: "comp-up",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9000/v1",
    };
    const first = applyCompositeEntries({
      kind: "sirius",
      compositeName: "comp",
      derived: [derived],
      current: [],
    });
    const withServes = first.next.map((e) => ({ ...e, serves: ["model-a"] }));
    saveSiriusProviders(withServes, path);

    const again = applyCompositeEntries({
      kind: "sirius",
      compositeName: "comp",
      derived: [derived],
      current: loadSiriusProviders(path),
    });
    expect(again.conflicts).toEqual([]);
    expect(again.changed).toBe(false);

    const joined = applyCompositeEntries({
      kind: "sirius",
      compositeName: "comp2",
      derived: [derived],
      current: loadSiriusProviders(path),
    });
    expect(joined.conflicts).toEqual([]);
    expect(joined.next[0]!.serves).toEqual(["model-a"]);
    expect(joined.next[0]!.ownership?.compositeNames).toEqual(["comp", "comp2"]);
  });
});

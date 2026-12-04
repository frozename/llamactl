import { expect, test } from "bun:test";

const ROOT_SPECIFIER = "@llamactl/core";

const scaffoldExports = [
  {
    exportKey: "./reasoning/effort",
    namespace: "reasoningEffort",
    specifier: "@llamactl/core/reasoning/effort",
    target: "./src/reasoning/effort.ts",
  },
  {
    exportKey: "./routing/logical-models",
    namespace: "routingLogicalModels",
    specifier: "@llamactl/core/routing/logical-models",
    target: "./src/routing/logical-models.ts",
  },
  {
    exportKey: "./resources/components",
    namespace: "resourcesComponents",
    specifier: "@llamactl/core/resources/components",
    target: "./src/resources/components.ts",
  },
  {
    exportKey: "./resources/derive-hf-config",
    namespace: "resourcesDeriveHfConfig",
    specifier: "@llamactl/core/resources/derive-hf-config",
    target: "./src/resources/derive-hf-config.ts",
  },
  {
    exportKey: "./residency/memory-admission",
    namespace: "residencyMemoryAdmission",
    specifier: "@llamactl/core/residency/memory-admission",
    target: "./src/residency/memory-admission.ts",
  },
  {
    exportKey: "./residency/memory-admission-sim",
    namespace: "residencyMemoryAdmissionSim",
    specifier: "@llamactl/core/residency/memory-admission-sim",
    target: "./src/residency/memory-admission-sim.ts",
  },
  {
    exportKey: "./telemetry/completion-telemetry",
    namespace: "telemetryCompletionTelemetry",
    specifier: "@llamactl/core/telemetry/completion-telemetry",
    target: "./src/telemetry/completion-telemetry.ts",
  },
] as const;

test("qwen4 scaffold modules resolve through package subpaths and root namespaces", async () => {
  const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
    exports: Record<string, string>;
  };
  const root = (await import(ROOT_SPECIFIER)) as Record<string, unknown>;

  for (const entry of scaffoldExports) {
    expect(pkg.exports[entry.exportKey]).toBe(entry.target);
    const module = (await import(entry.specifier)) as Record<string, unknown>;
    expect(typeof module).toBe("object");
    expect(typeof root[entry.namespace]).toBe("object");
    expect(root[entry.namespace]).not.toBeNull();
  }
});

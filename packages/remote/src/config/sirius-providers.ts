import { isSiriusReservedEnv } from "@llamactl/core/config/secret";
import {
  type addManagedInput,
  disabledProvider,
  type ManagedProvider,
  ManagedProviderV1,
  uniqueManagedBindings,
} from "@llamactl/core/routing/managed-provider";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

import { atomicWriteFileSync } from "../atomic-write.js";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "../safe-fs.js";
import { CompositeOwnershipSchema } from "../workload/gateway-catalog/schema.js";

/**
 * llamactl-owned storage for sirius provider configs. Users set up
 * OpenAI/Anthropic/Together/etc. keys via `llamactl sirius
 * add-provider` (or the UI); sirius reads this file at boot to
 * register the providers on its side. llamactl is the friendly front
 * end; sirius is the runtime.
 *
 * File format (YAML):
 *
 *     apiVersion: llamactl/v1
 *     kind: SiriusProviderList
 *     providers:
 *       - name: openai
 *         kind: openai
 *         apiKeyRef: $OPENAI_API_KEY
 *       - name: anthropic
 *         kind: anthropic
 *         apiKeyRef: ~/.llamactl/keys/anthropic
 *       - name: custom-llama
 *         kind: openai-compatible
 *         baseUrl: http://gpu-host.lan:8000/v1
 *         apiKeyRef: $CUSTOM_KEY        # optional
 *       - name: hosted
 *         kind: openai-compatible
 *         baseUrl: https://api.example.com/v1
 *         apiKeyRef: $HOSTED_KEY
 *         serves:                        # optional, read by sirius
 *           - {id: model-a, tools: true, contextWindow: 131072}
 *           - model-b
 */

export const SiriusProviderKindSchema = z.enum([
  "openai",
  "anthropic",
  "together",
  "groq",
  "mistral",
  "openai-compatible",
]);
export type SiriusProviderKind = z.infer<typeof SiriusProviderKindSchema>;

export const SiriusProviderSchema = z.object({
  /** Stable id used by sirius as the provider name. */
  name: z.string().min(1),
  kind: SiriusProviderKindSchema,
  /** Env var (`$VAR`) or file path. Optional for
   *  `openai-compatible` when the upstream is anonymous. */
  apiKeyRef: z
    .string()
    .refine((ref) => !isSiriusReservedEnv(ref.trim().replace(/^(?:env:|\$)/, "")))
    .optional(),
  schemaVersion: z.never().optional(),
  poolId: z.never().optional(),
  mode: z.never().optional(),
  generation: z.never().optional(),
  models: z.never().optional(),
  /** Required for `openai-compatible`; defaulted from the kind for
   *  the named providers (openai, anthropic, …). */
  baseUrl: z.url().optional(),
  displayName: z.string().optional(),
  ownership: CompositeOwnershipSchema.optional(),
  /** Models Sirius offers from this provider, with their limits and
   *  whether they take tools. Kept exactly as written: Sirius validates
   *  it per entry and skips only an entry it rejects, while a failed
   *  parse here would make the whole file unreadable to llamactl. */
  serves: z.unknown().optional(),
});
export type SiriusProvider = z.infer<typeof SiriusProviderSchema>;

const SiriusProviderFileSchema = z
  .strictObject({
    apiVersion: z.literal("llamactl/v1").default("llamactl/v1"),
    kind: z.literal("SiriusProviderList").default("SiriusProviderList"),
    providers: z.array(SiriusProviderSchema).default([]),
    managedProviders: z.array(ManagedProviderV1).optional(),
  })
  .refine(uniqueManagedBindings);
type SiriusProviderFile = z.infer<typeof SiriusProviderFileSchema>;

export function defaultSiriusProvidersPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["LLAMACTL_SIRIUS_PROVIDERS"]?.trim();
  if (override) return override;
  const devStorage = env["DEV_STORAGE"]?.trim();
  if (devStorage) return join(devStorage, "sirius-providers.yaml");
  return join(homedir(), ".llamactl", "sirius-providers.yaml");
}

export function loadSiriusProviders(path: string = defaultSiriusProvidersPath()): SiriusProvider[] {
  return readProviderFile(path).providers;
}

function readProviderFile(path: string): SiriusProviderFile {
  try {
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
    return SiriusProviderFileSchema.parse(parseYaml(raw) ?? {});
  } catch {
    // YAML diagnostics may include source lines containing credentials.
    throw new Error("Invalid or unreadable SiriusProviderList");
  }
}

function updateProviderFile(
  path: string,
  change: (file: SiriusProviderFile) => SiriusProviderFile,
): SiriusProviderFile {
  mkdirSync(dirname(path), { recursive: true });
  // Separate CLI and daemon processes can otherwise resurrect a disabled generation.
  const lock = path + ".lock";
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    const file = SiriusProviderFileSchema.parse(change(readProviderFile(path)));
    atomicWriteFileSync(path, stringifyYaml(file));
    return file;
  } finally {
    unlinkSync(lock);
  }
}

export function saveSiriusProviders(
  providers: readonly SiriusProvider[],
  path: string = defaultSiriusProvidersPath(),
): void {
  updateProviderFile(path, (file) => ({ ...file, providers: [...providers] }));
}

function configuredPath(): string {
  const path = process.env["LLAMACTL_SIRIUS_PROVIDERS"]?.trim();
  const runtime = process.env["LLAMACTL_PROVIDERS_FILE"]?.trim();
  if (!path || !isAbsolute(path) || (runtime && runtime !== path))
    throw new Error("Set an absolute LLAMACTL_SIRIUS_PROVIDERS matching LLAMACTL_PROVIDERS_FILE");
  return path;
}

export type ProviderProjection = Omit<ManagedProvider, "schemaVersion" | "apiKeyRef">;
export function inspectManagedProviders(): ProviderProjection[] {
  return (readProviderFile(configuredPath()).managedProviders ?? []).map(projectProvider);
}

function projectProvider({
  name,
  kind,
  poolId,
  models,
  mode,
  generation,
}: ManagedProvider): ProviderProjection {
  return { name, kind, poolId, models, mode, generation };
}

export function changeManagedProviders(
  change: { add: z.infer<typeof addManagedInput> } | { disable: string },
): ProviderProjection[] {
  const next = updateProviderFile(configuredPath(), (file) => {
    const current = file.managedProviders ?? [];
    const generation = (current[0]?.generation ?? 0) + 1;
    const entries = current.map((p) => ({ ...p, generation }));
    if ("add" in change) entries.push(disabledProvider(change.add, generation));
    else {
      const entry = entries.find((p) => p.name === change.disable);
      if (!entry) throw new Error("Unknown managed provider");
      if (entry.mode === "DISABLED") return file;
      entry.mode = "DISABLED";
    }
    return { ...file, managedProviders: entries };
  });
  return next.managedProviders?.map(projectProvider) ?? [];
}

export function upsertSiriusProvider(
  providers: readonly SiriusProvider[],
  entry: SiriusProvider,
): SiriusProvider[] {
  const filtered = providers.filter((p) => p.name !== entry.name);
  return [...filtered, entry];
}

export function removeSiriusProvider(
  providers: readonly SiriusProvider[],
  name: string,
): SiriusProvider[] {
  return providers.filter((p) => p.name !== name);
}

/** Default OpenAI-compat base URLs for the named provider kinds. */
export const SIRIUS_PROVIDER_DEFAULT_BASE_URLS: Record<SiriusProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  together: "https://api.together.xyz/v1",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
  "openai-compatible": "",
};

export { forecastInput } from "@llamactl/core/routing/credit-forecast";

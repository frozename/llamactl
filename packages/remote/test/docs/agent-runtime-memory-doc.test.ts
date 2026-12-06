// Part of #367
// Pins docs/agent-runtime-memory.md to the agent runtime memory source names.
import {
  evaluateRuntimeMemoryBudget,
  type MemoryReading,
  type RuntimeMemorySample,
} from "@llamactl/core/resources/memory";
import { PEER_FETCH_MAX_BODY_BYTES } from "@llamactl/fleet-supervisor/peer-fetch";
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import * as ragFilesystemFetcher from "../../src/rag/pipeline/fetchers/filesystem.js";
import * as ragHttpFetcher from "../../src/rag/pipeline/fetchers/http.js";
import { existsSync, readFileSync } from "../../src/safe-fs.js";
import {
  SESSIONS_INGEST_MAX_QUEUED_BYTES,
  SESSIONS_INGEST_MAX_QUEUED_RECORDS,
} from "../../src/search/ingest/sessions.js";
import * as chatAdmission from "../../src/server/chat-admission.js";
import { registry } from "../../src/server/metrics.js";
import { PEER_SNAPSHOT_MAX_BODY_BYTES } from "../../src/server/peer-snapshot-poller.js";
import * as ragChatEndpoint from "../../src/server/rag-chat-endpoint.js";
import { REGISTER_MAX_BODY_BYTES } from "../../src/server/register.js";
import { TUNNEL_RELAY_MAX_BODY_BYTES } from "../../src/server/tunnel-relay.js";

const REPO = resolve(import.meta.dir, "../../../..");

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const flat = (text: string): string => text.replaceAll(/\s+/g, " ");

const doc = flat(readOrEmpty(join(REPO, "docs/agent-runtime-memory.md")));
const agentCli = readOrEmpty(join(REPO, "packages/cli/src/commands/agent.ts"));
const serveSrc = readOrEmpty(join(REPO, "packages/remote/src/server/serve.ts"));
const metricsSrc = readOrEmpty(join(REPO, "packages/remote/src/server/metrics.ts"));
const procMemSrc = readOrEmpty(join(REPO, "packages/remote/src/server/process-memory.ts"));
const coreMemSrc = readOrEmpty(join(REPO, "packages/core/src/resources/memory.ts"));
const readme = readOrEmpty(join(REPO, "README.md"));

describe("docs/agent-runtime-memory.md (#367)", () => {
  test("serve flags, env fallbacks and validation are documented", () => {
    for (const needle of [
      "# Agent runtime memory",
      "`llamactl agent serve --runtime-role=<role>`",
      "`--memory-budget-bytes=<n>`",
      "`LLAMACTL_AGENT_RUNTIME_ROLE`",
      "`LLAMACTL_AGENT_MEMORY_BUDGET_BYTES`",
      "`^[a-z][a-z0-9_-]{0,31}$`",
      "`Number.MAX_SAFE_INTEGER`",
      "A flag wins over its environment variable",
      "exits 1 before it reads `agent.yaml`",
      "A budget without a role is reported under the role `agent`.",
      "Without either, the agent installs no process memory reader",
    ]) {
      expect(doc).toContain(needle);
    }

    for (const prefix of [
      "agent serve: invalid --runtime-role:",
      "agent serve: invalid --memory-budget-bytes:",
      "agent serve: invalid LLAMACTL_AGENT_RUNTIME_ROLE:",
      "agent serve: invalid LLAMACTL_AGENT_MEMORY_BUDGET_BYTES:",
    ]) {
      expect(doc).toContain(`\`${prefix}\``);
      expect(agentCli).toContain(prefix);
    }
    expect(agentCli).toContain("const RUNTIME_ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;");
    expect(agentCli).toContain('flags.runtimeRole ?? env["LLAMACTL_AGENT_RUNTIME_ROLE"]');
    expect(serveSrc).toContain('role: opts.runtimeRole ?? "agent"');
    expect(serveSrc).toContain(
      "if (opts.runtimeRole === undefined && opts.runtimeMemoryBudgetBytes === undefined) return;",
    );
  });

  test("every runtime memory gauge is documented with its labels", () => {
    const forms = {
      llamactl_agent_runtime_memory_bytes: "role,node,kind",
      llamactl_agent_runtime_memory_budget_bytes: "role,node",
      llamactl_agent_runtime_memory_charged_bytes: "role,node,basis",
      llamactl_agent_runtime_memory_over_budget: "role,node",
    };

    for (const [name, labels] of Object.entries(forms)) {
      expect(doc).toContain(`\`${name}{${labels}}\``);
    }
    expect(doc).toContain(
      "The budget, charged and over-budget series are present only when a budget is set",
    );

    const names = [
      ...metricsSrc.matchAll(/name: "(llamactl_agent_runtime_memory[a-z_]*)"/g),
    ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
    expect([...names].sort()).toEqual(Object.keys(forms).sort());
    for (const name of Object.keys(forms)) {
      expect(registry.getSingleMetric(name)).toBeDefined();
    }
  });

  test("every memory kind the gauge emits has a doc table row", () => {
    const expected = [
      "array_buffers",
      "external",
      "footprint",
      "heap_total",
      "heap_used",
      "rss",
      "rss_anon",
      "rss_file",
      "rss_shmem",
      "swap",
    ];

    for (const kind of expected) {
      expect(doc).toContain(`| \`${kind}\` |`);
    }

    const kinds = [
      ...new Set(
        [...metricsSrc.matchAll(/kind: "([a-z_]+)"/g)].flatMap((match) =>
          match[1] === undefined ? [] : [match[1]],
        ),
      ),
    ].sort();
    expect(kinds).toEqual(expected);
  });

  test("charge basis, footprint sources and the budget's non-enforcement are documented", () => {
    for (const needle of [
      "`darwin:proc_pid_rusage ri_phys_footprint`",
      "`linux:/proc/self/status RssAnon+VmSwap`",
      '`basis="footprint"`',
      '`basis="rss"`',
      "never summed",
      "exceed the budget",
      "observability only",
      "`IOAccelerator`",
      "`VM_MEMORY_IOACCELERATOR`",
    ]) {
      expect(doc).toContain(needle);
    }

    expect(procMemSrc).toContain("darwin:proc_pid_rusage ri_phys_footprint");
    expect(procMemSrc).toContain("linux:/proc/self/status RssAnon+VmSwap");
    expect(coreMemSrc).toContain('basis: "footprint",');
    expect(coreMemSrc).toContain('basis: "rss",');
    const withinBudgetLine = "withinBudget: chargedBytes <= budget.maxBytes";
    expect(coreMemSrc.split(withinBudgetLine).length - 1).toBe(2);
  });

  test("a charge exactly equal to the budget is within it on both bases", () => {
    const nowMs = 1_000;
    const ok = (bytes: number, source: string): MemoryReading => ({
      bytes,
      observedAtMs: nowMs,
      source,
      status: "ok",
    });
    const unsupported: MemoryReading = {
      bytes: null,
      observedAtMs: null,
      source: "",
      status: "unsupported",
    };
    const sample = (footprint: MemoryReading): RuntimeMemorySample => ({
      role: "agent",
      rss: ok(4096, "process.memoryUsage"),
      footprint,
      jsHeapUsed: unsupported,
      external: unsupported,
      device: { ...unsupported, scope: "unknown" },
    });
    const options = { nowMs, maxAgeMs: 0 };

    for (const [footprint, basis] of [
      [ok(4096, "test-footprint"), "footprint"],
      [unsupported, "rss"],
    ] as const) {
      const atBudget = evaluateRuntimeMemoryBudget(
        sample(footprint),
        { role: "agent", maxBytes: 4096 },
        options,
      );
      expect(atBudget).toMatchObject({
        known: true,
        basis,
        chargedBytes: 4096,
        withinBudget: true,
      });
      const overBudget = evaluateRuntimeMemoryBudget(
        sample(footprint),
        { role: "agent", maxBytes: 4095 },
        options,
      );
      expect(overBudget).toMatchObject({ known: true, basis, withinBudget: false, overBytes: 1 });
    }
  });

  test("the scrape coerces a malformed ok footprint to unsupported rather than refusing", () => {
    expect(doc).toContain(
      'On the scrape, a footprint read that reports ok but carries negative or NaN bytes is treated as unsupported before the charge is computed (`footprintMemoryReading` in `packages/remote/src/server/metrics.ts`): no `footprint` kind is published for it and the charge falls back to `basis="rss"`.',
    );
    expect(doc).toContain(
      "applies only to a caller that passes it such a reading directly; the scrape never does.",
    );
    expect(doc).not.toContain("refuses the verdict outright");
    expect(metricsSrc).toContain(
      'if (footprint?.status !== "ok" || !finiteNonnegativeByteCount(footprint.bytes)) {',
    );
    expect(coreMemSrc).toContain('if (footprintVerdict.refusal === "invalid-input") {');
  });

  test("bounded retained state from earlier #367 slices is tabled with the live values", () => {
    const rows = [
      {
        name: "PEER_SNAPSHOT_MAX_BODY_BYTES",
        expected: 2 * 1024 * 1024,
        label: "2 MiB",
        file: "packages/remote/src/server/peer-snapshot-poller.ts",
        imported: PEER_SNAPSHOT_MAX_BODY_BYTES,
      },
      {
        name: "PEER_FETCH_MAX_BODY_BYTES",
        expected: 2 * 1024 * 1024,
        label: "2 MiB",
        file: "packages/fleet-supervisor/src/peer-fetch.ts",
        imported: PEER_FETCH_MAX_BODY_BYTES,
      },
      {
        name: "REGISTER_MAX_BODY_BYTES",
        expected: 64 * 1024,
        label: "64 KiB",
        file: "packages/remote/src/server/register.ts",
        imported: REGISTER_MAX_BODY_BYTES,
      },
      {
        name: "TUNNEL_RELAY_MAX_BODY_BYTES",
        expected: 16 * 1024 * 1024,
        label: "16 MiB",
        file: "packages/remote/src/server/tunnel-relay.ts",
        imported: TUNNEL_RELAY_MAX_BODY_BYTES,
      },
      {
        name: "SESSIONS_INGEST_MAX_QUEUED_BYTES",
        expected: 4 * 1024 * 1024,
        label: "4 MiB",
        file: "packages/remote/src/search/ingest/sessions.ts",
        imported: SESSIONS_INGEST_MAX_QUEUED_BYTES,
      },
      {
        name: "SESSIONS_INGEST_MAX_QUEUED_RECORDS",
        expected: 4096,
        label: "4096 records",
        file: "packages/remote/src/search/ingest/sessions.ts",
        imported: SESSIONS_INGEST_MAX_QUEUED_RECORDS,
      },
      {
        name: "CHAT_MAX_QUEUED_BYTES",
        expected: 32 * 1024 * 1024,
        label: "32 MiB",
        file: "packages/remote/src/server/chat-admission.ts",
        imported:
          "CHAT_MAX_QUEUED_BYTES" in chatAdmission
            ? chatAdmission.CHAT_MAX_QUEUED_BYTES
            : undefined,
      },
      {
        name: "RAG_CHAT_MAX_BODY_BYTES",
        expected: 32 * 1024 * 1024,
        label: "32 MiB",
        file: "packages/remote/src/server/rag-chat-endpoint.ts",
        imported:
          "RAG_CHAT_MAX_BODY_BYTES" in ragChatEndpoint
            ? ragChatEndpoint.RAG_CHAT_MAX_BODY_BYTES
            : undefined,
      },
      {
        name: "RAG_FILE_MAX_BYTES",
        expected: 8 * 1024 * 1024,
        label: "8 MiB",
        file: "packages/remote/src/rag/pipeline/fetchers/filesystem.ts",
        imported:
          "RAG_FILE_MAX_BYTES" in ragFilesystemFetcher
            ? ragFilesystemFetcher.RAG_FILE_MAX_BYTES
            : undefined,
      },
      {
        name: "RAG_HTTP_PAGE_MAX_BODY_BYTES",
        expected: 8 * 1024 * 1024,
        label: "8 MiB",
        file: "packages/remote/src/rag/pipeline/fetchers/http.ts",
        imported:
          "RAG_HTTP_PAGE_MAX_BODY_BYTES" in ragHttpFetcher
            ? ragHttpFetcher.RAG_HTTP_PAGE_MAX_BODY_BYTES
            : undefined,
      },
      {
        name: "RAG_HTTP_ROBOTS_MAX_BODY_BYTES",
        expected: 512 * 1024,
        label: "512 KiB",
        file: "packages/remote/src/rag/pipeline/fetchers/http.ts",
        imported:
          "RAG_HTTP_ROBOTS_MAX_BODY_BYTES" in ragHttpFetcher
            ? ragHttpFetcher.RAG_HTTP_ROBOTS_MAX_BODY_BYTES
            : undefined,
      },
    ];

    expect(doc).toContain("robots.txt is parsed from its first 512 KiB only");
    expect(doc).toContain(
      "a filesystem or git source file larger than 8 MiB is skipped with a warning before it is read",
    );

    for (const row of rows) {
      expect(doc).toContain(`| \`${row.name}\` | ${row.label} | \`${row.file}\` |`);
    }
    for (const row of rows) {
      expect(row.imported).toBe(row.expected);
      expect(readOrEmpty(join(REPO, row.file))).toContain(`export const ${row.name}`);
    }
  });

  test("README lists the doc", () => {
    expect(flat(readme)).toContain("`docs/agent-runtime-memory.md`");
  });
});

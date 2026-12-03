import type { PlannerExecutor } from "@novaproto/mcp";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OpsChatStreamEvent } from "../src/ops-chat/loop-schema.js";

import { resetSessions, runLoopExecutor, sessionCount } from "../src/ops-chat/loop-executor.js";
import { sessionEventBus } from "../src/ops-chat/sessions/event-bus.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let plannerCalls = 0;

const noWorkExecutor: PlannerExecutor = {
  name: "no-work",
  async generate() {
    plannerCalls += 1;
    await Promise.resolve();
    return {
      ok: true,
      rawPlan: { steps: [], reasoning: "none", requiresConfirmation: false },
    };
  },
};

async function drain(): Promise<OpsChatStreamEvent[]> {
  const events: OpsChatStreamEvent[] = [];
  for await (const event of runLoopExecutor({
    goal: "noop",
    executor: noWorkExecutor,
    tools: [],
  })) {
    events.push(event);
  }
  return events;
}

/** The session_started journal write fails on `mkdir` under a file. */
function expectInitFailure(err: unknown): void {
  expect(err).toBeInstanceOf(Error);
  expect(err).toMatchObject({ code: "ENOTDIR" });
}

describe("loop-executor session-init failure cleanup", () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(() => {
    plannerCalls = 0;
    prev = process.env["DEV_STORAGE"];
    tmp = mkdtempSync(join(tmpdir(), "ops-loop-init-"));
    const blocker = join(tmp, "blocker");
    writeFileSync(blocker, "not a directory");
    process.env["DEV_STORAGE"] = blocker;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env["DEV_STORAGE"];
    else process.env["DEV_STORAGE"] = prev;
    resetSessions();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("a journal failure while starting a session releases its bus channel", async () => {
    const baseline = sessionEventBus.retainedChannelCount();
    const baseSessions = sessionCount();

    expectInitFailure(await drain().catch((err: unknown) => err));

    expect(plannerCalls).toBe(0);
    expect(sessionEventBus.retainedChannelCount()).toBe(baseline);
    expect(sessionCount()).toBe(baseSessions);
  });

  test("repeated start failures do not accumulate channels", async () => {
    const baseline = sessionEventBus.retainedChannelCount();

    for (let i = 0; i < 5; i += 1) {
      expectInitFailure(await drain().catch((err: unknown) => err));
    }

    expect(plannerCalls).toBe(0);
    expect(sessionEventBus.retainedChannelCount()).toBe(baseline);
  });

  test("a successful start after an init failure still releases its channel", async () => {
    expectInitFailure(await drain().catch((err: unknown) => err));
    expect(plannerCalls).toBe(0);
    const baseline = sessionEventBus.retainedChannelCount();
    const writable = mkdtempSync(join(tmpdir(), "ops-loop-init-writable-"));

    try {
      process.env["DEV_STORAGE"] = writable;
      const events = await drain();

      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(sessionEventBus.retainedChannelCount()).toBe(baseline);
    } finally {
      rmSync(writable, { recursive: true, force: true });
    }
  });
});

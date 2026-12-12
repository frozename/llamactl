import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, sectionRe } from "./helpers.js";

// Part of #517
// Kills: a missing or reworded doc sentence; a --json refusal still written
// to stderr; the JSON refusal payload emitted before keepAliveLaunchRefusal
// or after the detached-spawn path in runStart.
describe("#517 keep-alive start --json refusal", () => {
  test("D1: doc and source pin the keep-alive --json refusal payload", () => {
    const section = flat(sectionBody(sectionRe("direct modelhost start and stop")) ?? "");
    expect(section).toContain(
      'With `--json`, a local `llamactl keep-alive start` exclusive-group refusal prints `{ "ok": false, "pid": null, "error": "keep-alive start: residency lifecycle refused ..." }` on stdout and nothing on stderr, the same payload the agent\'s `keepAliveStart` reply prints on remote dispatch, and still exits 1 without spawning (#517).',
    );

    const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/keepAlive.ts"));
    const startBody = enclosingBody(cliSrc, "async function runStart(");
    expect(startBody, "runStart body").not.toBe("");
    expect(startBody).toContain("ok: false, pid: null");
    const payloadAt = startBody.indexOf("ok: false, pid: null");
    const gateAt = startBody.indexOf("keepAliveLaunchRefusal(");
    const execPathAt = startBody.indexOf("process.execPath");
    expect(gateAt, "runStart calls keepAliveLaunchRefusal").toBeGreaterThanOrEqual(0);
    expect(execPathAt, "runStart reaches the spawn path").toBeGreaterThanOrEqual(0);
    expect(payloadAt, "payload follows the residency gate").toBeGreaterThan(gateAt);
    expect(payloadAt, "payload precedes the spawn path").toBeLessThan(execPathAt);
  });
});

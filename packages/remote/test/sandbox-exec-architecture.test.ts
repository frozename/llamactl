import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";

import { readFileSync } from "../src/safe-fs.js";

const repo = resolve(import.meta.dir, "../../..");
const entry = join(repo, "packages/cli/src/commands/agent-sandbox-exec.ts");
const remote = join(repo, "packages/remote/src/sandbox");
const exports = new Map([
  ["@llamactl/remote/sandbox/relay-client", join(remote, "data-plane-relay-client.ts")],
  ["@llamactl/core/config/agent-config", join(repo, "packages/core/src/config/agent-config.ts")],
  [
    "@llamactl/core/config/agent-sandbox-config",
    join(repo, "packages/core/src/config/agent-sandbox-config.ts"),
  ],
]);
const scanImports = new Bun.Transpiler({ loader: "ts" });
const forbiddenImports =
  /^(?:@cell\/|bun:sqlite$|node:child_process$|child_process$)|(?:^|\/)sandbox\/(?:node|inventory)\.[jt]s$/;

function reachable(start: string): Set<string> {
  const visited = new Set<string>();
  const queue = [start];
  for (const source of queue) {
    if (visited.has(source)) {
      continue;
    }
    visited.add(source);
    expect(source).not.toMatch(forbiddenImports);
    for (const { path } of scanImports.scanImports(readFileSync(source, "utf8"))) {
      expect(path).not.toMatch(forbiddenImports);
      const next = path.startsWith(".")
        ? resolve(dirname(source), path.replace(/\.js$/, ".ts"))
        : exports.get(path);
      if (next !== undefined) {
        queue.push(next);
      }
    }
  }
  return visited;
}

test("the forced-command import graph stays independent of Cell service and backend modules", () => {
  const sources = reachable(entry);
  expect(sources).toContain(join(remote, "data-plane-relay-client.ts"));
  expect(sources).toContain(join(remote, "data-plane-relay-frames.ts"));
  expect(sources).not.toContain(join(remote, "data-plane-relay-server.ts"));
});

test("the forced command and relay do not access lease storage, recovery, or process environment writes", () => {
  const forbidden = [
    "createNodeService",
    "createControlPlane",
    "createAdmission",
    "LeaseStore",
    "recoverWorkspaces",
    "liveLeaseIds",
    "startSandboxSweep",
    "leaseDatabasePath",
    "execTokenKeyFile",
    "readExecTokenKey",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
  ];
  const files = [
    entry,
    join(remote, "data-plane-relay-client.ts"),
    join(remote, "data-plane-relay-frames.ts"),
    join(remote, "data-plane-relay-server.ts"),
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    expect(source).not.toMatch(/process\.env(?:\.[\w]+|\[[^\]]+\])?\s*=[^=]/);
    expect(forbidden.filter((word) => source.includes(word))).toEqual([]);
  }
});

test("the Linux backend pins the container child's XDG and bus configuration", () => {
  const backend = readFileSync(
    join(repo, "vendor/cell/packages/backends/src/linux/backend-options.ts"),
    "utf8",
  );
  expect(backend).toContain("XDG_RUNTIME_DIR: `/run/user/${");
  expect(backend).toContain("DBUS_SESSION_BUS_ADDRESS");
});

test("agent dispatch lazy-loads the forced command without test dependencies", () => {
  const agent = readFileSync(join(repo, "packages/cli/src/commands/agent.ts"), "utf8");
  expect(agent).toMatch(
    /case "sandbox-exec": \{\s+const \{ runSandboxExec \} = await import\("\.\/agent-sandbox-exec\.js"\);\s+return await runSandboxExec\(rest\);/,
  );
});

test("the running agent shares its single Cell service with the relay and closes the relay first", () => {
  const node = readFileSync(join(remote, "node.ts"), "utf8");
  expect(node.match(/\bcreateNodeService\(/g)).toHaveLength(1);
  expect(node).toContain('from "./data-plane-relay-server.js"');
  expect(node).toContain("service.handle(request)");
  const start = node.indexOf("await startDataPlaneRelay(");
  expect(start).toBeGreaterThan(node.indexOf("await createNodeService("));
  expect(start).toBeLessThan(node.indexOf("input.guard?.start("));
  const close = node.slice(node.indexOf("async function close(): Promise<void>"));
  expect(close).toContain("await relay.close()");
  expect(close).toContain("await closeSweep()");
  expect(close.indexOf("await relay.close()")).toBeLessThan(close.indexOf("await closeSweep()"));
});

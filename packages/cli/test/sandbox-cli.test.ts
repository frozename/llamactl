import type { ClientGrant } from "@cell/sdk";

import {
  type AcquireRequest,
  type DataPlaneRequest,
  encodeDataPlaneError,
  EXIT_TABLE,
  type HelloResponse,
  type Lease,
  type SandboxOffer,
} from "@cell/contract";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";

const bin = join(import.meta.dir, "../src/bin.ts");
const bearer = "ll_sbx_synthetic";
const client = "test-client";
const keyType = "ssh-ed25519";
const keyBytes = Buffer.concat([
  Buffer.from([0, 0, 0, keyType.length]),
  Buffer.from(keyType),
  Buffer.alloc(32, 19),
]);
const pin = (bytes: Uint8Array): string =>
  "SHA256:" + createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "");
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const knownHosts = `[127.0.0.1]:2222 ${keyType} ${keyBytes.toString("base64")}\n`;
const source = Buffer.from([0, 255, 66, 10, 0, 128]);
const argv = [
  "bun",
  "test",
  "--node",
  "child",
  "-n",
  "--context=child",
  "--cluster-config",
  "child.yaml",
  "",
] as const;
const hello: HelloResponse = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  root: "/repo",
  toolchains: { bun: ["1.4.3"] },
  verbs: ["hello", "version", "sync-plan", "sync-apply", "prepare", "exec", "run", "signal"],
};
const offer: SandboxOffer = {
  node: "test-node",
  enabled: true,
  draining: false,
  os: "linux",
  arch: "arm64",
  cpuCount: 4,
  flavours: [],
  pool: { memGiB: 8, usedGiB: 0, cpuQuotaPct: 100, slots: { total: 2, used: 0 } },
  host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 10, freeInodesPct: 90 },
  guard: { state: "open", probes: [] },
  kinds: [],
  classes: [],
  toolchains: { bun: [] },
  contract: "v1",
};
const lease: Lease = {
  leaseId: "test-lease",
  node: "test-node",
  expiresAt: 0,
  kind: "check",
  class: "check-m",
  flavour: "linux-container",
  workspaceKey: "test-workspace",
  limits: { memGiB: 1, cpuPct: 100, pids: 12, timeoutS: 900, outputMaxBytes: 4096 },
  client,
  tag: "tag",
  createdAt: 0,
  preemptible: true,
  state: "active",
};

type Fixture = (typeof EXIT_TABLE)[number];
type TestReply = {
  rc: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  hold?: boolean;
  raw?: boolean;
  hit?: boolean;
  need?: string[];
};
type Event = {
  name: string;
  request?: DataPlaneRequest;
  url?: string;
  method?: string;
  auth?: string | null;
  wire?: string;
  body?: string;
  knownHosts?: string;
  mode?: number;
  dirMode?: number;
  args?: string[];
};
const observedEvents = z.array(z.custom<Event>());

let tlsDir: string;
let ca: string;
let root: string;
let state: string;
let repo: string;
let home: string;
let transcript: string;
let replyFile: string;
let node: { endpoint: string; ca: string; sshBinary: string; spkiPin: string };
let servers: { stop(closeActiveConnections?: boolean): void }[];

function command(cmd: string[], cwd: string, data?: Uint8Array): Buffer {
  const result = Bun.spawnSync(cmd, {
    cwd,
    env: {
      HOME: cwd,
      TMPDIR: cwd,
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    ...(data === undefined ? {} : { stdin: data }),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout;
}

function privateFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
}

function writeNode(settings: unknown = node): void {
  privateFile(join(state, "node.json"), JSON.stringify(settings));
}

function writeClient(worktree = repo): void {
  privateFile(
    join(state, "client.json"),
    JSON.stringify({
      client,
      repositories: [{ worktree, repoKey: "test-repo", untracked: ["extra"] }],
      execEnv: { CHECK_MODE: "synthetic" },
    }),
  );
}

function prepareTls(name: string, san: string, serial: string): void {
  writeFileSync(
    join(tlsDir, name + ".ext"),
    "subjectAltName=" + san + "\nextendedKeyUsage=serverAuth\n",
  );
  command(
    [
      "/usr/bin/openssl",
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=d34-fake-node",
      "-keyout",
      name + ".key",
      "-out",
      name + ".csr",
    ],
    tlsDir,
  );
  command(
    [
      "/usr/bin/openssl",
      "x509",
      "-req",
      "-in",
      name + ".csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-set_serial",
      serial,
      "-out",
      name + ".pem",
      "-days",
      "2",
      "-extfile",
      name + ".ext",
    ],
    tlsDir,
  );
}

function provisionRepo(): void {
  mkdirSync(repo);
  command(["/usr/bin/git", "init", "-q"], repo);
  writeFileSync(join(repo, "package.json"), '{"packageManager":"bun@1.4.3"}\n');
  writeFileSync(join(repo, "bun.lock"), "synthetic lockfile\n");
  writeFileSync(join(repo, "tracked"), "old bytes");
  command(["/usr/bin/git", "add", "--", "package.json", "bun.lock", "tracked"], repo);
  writeFileSync(join(repo, "tracked"), source);
  writeFileSync(join(repo, "extra"), "approved untracked\n");
  writeFileSync(join(repo, "secret-extra"), "excluded untracked\n");
  writeClient();
}

function installFakes(): void {
  const head = `#!${process.execPath}\nimport { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const log = ${JSON.stringify(transcript)};
const note = (value) => appendFileSync(log, JSON.stringify(value) + "\\n");
const args = process.argv.slice(2);
`;
  writeFileSync(
    join(root, "ssh-keyscan"),
    head +
      `
note({ name: "keyscan", args });
process.stdout.write(${JSON.stringify("ignored " + keyType + " " + keyBytes.toString("base64") + "\n")});
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(root, "ssh"),
    head +
      `
const bytes = Buffer.from(await Bun.stdin.arrayBuffer());
const lf = bytes.indexOf(10);
const wire = bytes.subarray(0, lf + 1).toString();
const request = JSON.parse(wire);
const body = bytes.subarray(lf + 1);
const path = args.find((arg) => arg.startsWith("UserKnownHostsFile=")).split("=")[1];
note({ name: request.verb, request, wire, body: body.toString("base64"), args,
  knownHosts: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777,
  dirMode: statSync(dirname(path)).mode & 0o777 });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const need = JSON.parse(readFileSync(${JSON.stringify(replyFile)}, "utf8")).need ?? ["bun.lock","extra","package.json","tracked"];
switch (request.verb) {
  case "hello": send(${JSON.stringify(hello)}); break;
  case "sync-plan": send({ planId: "plan", need, remove: [] }); break;
  case "sync-apply": send({ applied: need.length, bytes: body.length }); break;
  case "prepare": {
    const result = JSON.parse(readFileSync(${JSON.stringify(replyFile)}, "utf8"));
    send({ cacheKey: "a".repeat(64), hit: result.hit ?? true, secs: 0.25 });
    break;
  }
  case "signal":
    send({ signalled: true });
    writeFileSync(${JSON.stringify(join(root, "signal-seen"))}, "yes");
    break;
  case "exec": {
    const result = JSON.parse(readFileSync(${JSON.stringify(replyFile)}, "utf8"));
    if (result.hold) {
      const end = Date.now() + 5000;
      while (!existsSync(${JSON.stringify(join(root, "signal-seen"))}) && Date.now() < end) await Bun.sleep(10);
      if (!existsSync(${JSON.stringify(join(root, "signal-seen"))})) process.exit(90);
    }
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (!result.raw) {
      if (result.timedOut) {
        const argv = request.args.argv;
        const tool = argv[0] === "bun" && argv[1] === "tsc" ? "tsc" : argv[0];
        process.stderr.write("sandbox-exec: " + tool + " timed out after " + request.args.timeoutS + "s\\n");
      }
      process.stderr.write("@@SANDBOX-RC " + result.rc + " 1.25 0.5 64@@\\n");
    }
    process.exit(result.rc);
  }
  default: process.exit(91);
}
`,
    { mode: 0o700 },
  );
}

function writeReply(reply: TestReply): void {
  privateFile(replyFile, JSON.stringify(reply));
}

beforeAll(() => {
  tlsDir = mkdtempSync(join(realpathSync(tmpdir()), "d34-tls-"));
  writeFileSync(
    join(tlsDir, "ca.cnf"),
    `[req]
distinguished_name=dn
x509_extensions=ca
prompt=no
[dn]
CN=d34-test-ca
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
`,
  );
  command(
    [
      "/usr/bin/openssl",
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-x509",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-days",
      "2",
      "-config",
      "ca.cnf",
    ],
    tlsDir,
  );
  ca = readFileSync(join(tlsDir, "ca.pem"), "utf8");
  prepareTls("good", "IP:127.0.0.1", "1");
  prepareTls("wrong-host", "DNS:wrong-host.invalid", "2");
});

afterAll(() => {
  rmSync(tlsDir, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "d34-cli-"));
  home = join(root, "home");
  state = join(home, ".config/llamactl/sandbox");
  repo = join(root, "repo");
  transcript = join(root, "events");
  replyFile = join(root, "reply");
  servers = [];
  mkdirSync(state, { mode: 0o700, recursive: true });
  writeFileSync(transcript, "");
  privateFile(join(state, "token"), bearer + "\n");
  privateFile(join(state, "id_ed25519"), "D34 synthetic identity\n");
  installFakes();
  provisionRepo();
  writeReply({ rc: 0, stdout: "child out\n", stderr: "child err\n" });
});

afterEach(() => {
  for (const server of servers) {
    server.stop(true);
  }
  rmSync(root, { recursive: true, force: true });
});

function fromFixture(request: Pick<AcquireRequest, "kind" | "class">, ttlS = 900): ClientGrant {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + ttlS;
  const scoped = { ...lease, expiresAt, kind: request.kind, class: request.class };
  const {
    client: _client,
    tag: _tag,
    createdAt: _at,
    preemptible: _preempt,
    state: _state,
    ...grant
  } = scoped;
  const claims = {
    v: 1,
    aud: "cell:sandbox-exec",
    node: grant.node,
    leaseId: grant.leaseId,
    client,
    kind: grant.kind,
    class: grant.class,
    workspaceKey: grant.workspaceKey,
    verbs: hello.verbs,
    iat: now,
    exp: expiresAt,
  };
  const execToken =
    Buffer.from(JSON.stringify(claims)).toString("base64url") + "." + "A".repeat(43);
  return {
    ok: true,
    ...grant,
    execToken,
    ssh: { host: "127.0.0.1", port: 2222, user: "sandbox", hostKeyFingerprint: pin(keyBytes) },
  };
}

function wrap(data: unknown): Response {
  return Response.json({ result: { data } });
}

function standardReply(name: string, wire: string): Response {
  switch (name) {
    case "sandbox.acquire":
      return wrap(fromFixture(JSON.parse(wire) as AcquireRequest));
    case "sandbox.release":
      return wrap({ released: true });
    case "sandbox.offer":
      return wrap(offer);
    case "sandbox.list":
      return wrap([lease]);
    default:
      return new Response("unexpected request", { status: 500 });
  }
}

function listen(
  respond: (
    name: string,
    wire: string,
    priorEvents: Event[],
  ) => Response | Promise<Response> = standardReply,
  certificate = "good",
): void {
  const cert = readFileSync(join(tlsDir, certificate + ".pem"), "utf8");
  const key = readFileSync(join(tlsDir, certificate + ".key"), "utf8");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert, key },
    async fetch(request) {
      const url = new URL(request.url);
      const name = url.pathname.slice("/trpc/".length);
      const wire = await request.text();
      // The SSH fixture can append exec from another process while this request is being recorded.
      const priorEvents = events();
      appendFileSync(
        transcript,
        JSON.stringify({
          name,
          url: url.pathname + url.search,
          method: request.method,
          auth: request.headers.get("Authorization"),
          wire,
        }) + "\n",
      );
      return await respond(name, wire, priorEvents);
    },
  });
  servers.push(server);
  node = {
    endpoint: `https://127.0.0.1:${String(server.port)}/trpc`,
    ca,
    spkiPin: pin(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })),
    sshBinary: join(root, "ssh"),
  };
  writeNode();
}

function events(): Event[] {
  const text = readFileSync(transcript, "utf8").trim();
  return observedEvents.parse(
    text === "" ? [] : text.split("\n").map((line) => JSON.parse(line) as unknown),
  );
}

function runArgs(
  options: {
    tag?: string;
    child?: readonly string[];
    kind?: string;
    timeout?: number;
    worktree?: string;
  } = {},
): string[] {
  const { tag = "", child = argv, kind = "test", timeout, worktree = repo } = options;
  return [
    "sandbox",
    "run",
    "--worktree",
    worktree,
    "--cwd",
    ".",
    "--class",
    kind,
    "--local",
    "defer",
    "--shadow",
    "never",
    ...(timeout === undefined ? [] : ["--timeout", String(timeout)]),
    "--tag",
    tag,
    "--",
    ...child,
  ];
}

function launch(
  args: string[],
  extraEnv: Record<string, string> = {},
  merged = false,
): {
  proc: { exitCode: number | null; kill(signal: NodeJS.Signals): void };
  result: Promise<{ rc: number; stdout: string; stderr: string }>;
} {
  const command = [process.execPath, bin, ...args];
  const proc = Bun.spawn(merged ? ["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...command] : command, {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      HOME: home,
      TMPDIR: root,
      PATH: dirname(process.execPath) + ":/usr/bin:/bin",
      ...extraEnv,
    },
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const result = Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).then(([rc, stdout, stderr]) => ({ rc, stdout, stderr }));
  return { proc, result };
}

function defer(reason: string): { rc: number; stdout: string; stderr: string } {
  return { rc: 75, stdout: "", stderr: `llamactl sandbox: DEFER ${reason}\n` };
}

function entry(name: string): Event {
  const found = events().find((event) => event.name === name);
  expect(found, name).toBeDefined();
  return found!;
}

test("usage, project-build fallback, disable switches and setup failure have ordered precedence", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  const usage = { rc: 64, stdout: "", stderr: "" };
  expect(await launch(["sandbox", "run"], disabled).result).toEqual(usage);
  expect(await launch(["sandbox", "list", "other"]).result).toEqual(usage);
  expect(events()).toEqual([]);
});

test("usage, project-build fallback checks invalid release and sandbox help", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const usage = { rc: 64, stdout: "", stderr: "" };
  expect(await launch(["sandbox", "release", ""]).result).toEqual(usage);
  expect((await launch(["sandbox", "--help"]).result).stdout).toContain("sandbox offer");
  expect(events()).toEqual([]);
});

test("usage, project-build fallback honors file and environment disable switches before setup", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  privateFile(join(state, "remote-heavy.disabled"), "");
  expect(await launch(runArgs()).result).toEqual(defer("disabled"));
  unlinkSync(join(state, "remote-heavy.disabled"));
  expect(await launch(runArgs(), disabled).result).toEqual(defer("disabled"));
  expect(events()).toEqual([]);
});

test("usage, project-build fallback reports missing node setup for run and offer", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  expect(await launch(runArgs({ child: ["bun", "tsc", "--noEmit"] })).result).toEqual(
    defer("client_error"),
  );
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("client_error"));
  expect(events()).toEqual([]);
});

test.each([
  [["--node", "local"]],
  [["-n", "local"]],
  [["--context=x"]],
  [["--cluster-config", "unused"]],
])("usage, project-build fallback leading options %j", async (flags) => {
  listen();
  unlinkSync(join(state, "node.json"));
  expect(await launch([...flags, ...runArgs({ tag: "--node" })]).result).toEqual({
    rc: 64,
    stdout: "",
    stderr: "",
  });
  expect(events()).toEqual([]);
});

test.each([
  [["bun", "tsc", "-b"]],
  [["bun", "x", "vue-tsc", "--build"]],
  [["/synthetic/tsc", "--build"]],
  [["npx", "--yes", "tsc", "-b"]],
  [["npx", "--package", "typescript", "tsc", "--build"]],
  [["bunx", "--bun", "vue-tsc", "--build"]],
])("usage, project-build fallback wrapper %j", async (child) => {
  listen();
  unlinkSync(join(state, "node.json"));
  privateFile(join(state, "remote-heavy.disabled"), "");
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  expect(await launch(runArgs({ child }), disabled).result).toEqual(defer("toolchain_unsupported"));
  expect(events()).toEqual([]);
});

test("project-build wrapper options identify only the invoked tool", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  expect(
    await launch(
      runArgs({ child: ["/synthetic/npx", "--yes", "/synthetic/tsc", "--build"] }),
      disabled,
    ).result,
  ).toEqual(defer("toolchain_unsupported"));
  expect(events()).toEqual([]);
});

test.each([
  [["npx", "--package=typescript", "tsc", "-b"], "toolchain_unsupported"],
  [["bun", "x", "--bun", "/synthetic/vue-tsc", "-b"], "toolchain_unsupported"],
  [["vue-tsc", "-b"], "toolchain_unsupported"],
  [["echo", "tsc", "-b"], "disabled"],
  [["npx", "--yes", "other", "tsc", "--build"], "disabled"],
  [["npx", "--package", "tsc", "other", "--build"], "disabled"],
  [["bunx", "--bun", "vue-tsc", "--noEmit"], "disabled"],
  [["tsc", "--", "--build"], "disabled"],
])("project-build wrapper options identify only the invoked tool: %j", async (child, reason) => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  expect(await launch(runArgs({ child }), disabled).result).toEqual(defer(reason));
  expect(events()).toEqual([]);
});

test("npx short package option consumes the package name before project-build fallback", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  expect(
    await launch(runArgs({ child: ["npx", "-p", "typescript", "tsc", "-b"] }), disabled).result,
  ).toEqual(defer("toolchain_unsupported"));
  expect(
    await launch(runArgs({ child: ["npx", "-p", "tsc", "other", "--build"] }), disabled).result,
  ).toEqual(defer("disabled"));
  expect(events()).toEqual([]);
});

test("npx option terminator ends wrapper parsing before project-build fallback", async () => {
  listen();
  unlinkSync(join(state, "node.json"));
  const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
  expect(await launch(runArgs({ child: ["npx", "--", "tsc", "-b"] }), disabled).result).toEqual(
    defer("toolchain_unsupported"),
  );
  expect(events()).toEqual([]);
});

test.each([
  [["npx", "--", "other", "tsc", "-b"]],
  [["npx", "--", "-p", "typescript", "tsc", "-b"]],
  [["npx", "--", "tsc", "--", "-b"]],
])(
  "npx option terminator ends wrapper parsing before project-build fallback: %j",
  async (child) => {
    listen();
    unlinkSync(join(state, "node.json"));
    const disabled = { PENUMBRA_REMOTE_HEAVY: "0" };
    expect(await launch(runArgs({ child }), disabled).result).toEqual(defer("disabled"));
    expect(events()).toEqual([]);
  },
);

test("ordinary unenrolled worktrees defer before any request", async () => {
  listen();
  const other = join(root, "other");
  mkdirSync(other);
  command(["/usr/bin/git", "init", "-q"], other);
  expect(await launch(runArgs({ worktree: other })).result).toEqual(defer("repo_not_allowed"));
  expect(events()).toEqual([]);
});

test.each([
  ["extra field", (): unknown => ({ ...node, extra: true })],
  ["query", (): unknown => ({ ...node, endpoint: node.endpoint + "?input=alternate" })],
  ["path", (): unknown => ({ ...node, endpoint: node.endpoint + "/sandbox.offer" })],
  ["HTTP", (): unknown => ({ ...node, endpoint: node.endpoint.replace("https", "http") })],
  ["pin", (): unknown => ({ ...node, spkiPin: "bad pin" })],
  ["CA", (): unknown => ({ ...node, ca: "malformed PEM" })],
  ["SSH binary", (): unknown => ({ ...node, sshBinary: "ssh" })],
])("unsafe or malformed node state is refused: %s", async (_name, value) => {
  listen();
  writeNode(value());
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("client_error"));
  expect(events()).toEqual([]);
});

test("unsafe or malformed node and credential state is refused without credential fallback", async () => {
  listen();
  writeNode();
  const token = join(state, "token");
  const otherToken = join(root, "extra-token");
  privateFile(otherToken, bearer);
  unlinkSync(token);
  expect(
    await launch(["sandbox", "offer"], { SANDBOX_TOKEN: bearer, KUBECONFIG: otherToken }).result,
  ).toEqual(defer("client_error"));
  symlinkSync(otherToken, token);
  expect(await launch(runArgs()).result).toEqual(defer("client_error"));
  expect(events()).toEqual([]);
});

test("operator tokens and group-readable sandbox tokens are refused", async () => {
  listen();
  writeNode();
  const token = join(state, "token");
  unlinkSync(token);
  privateFile(token, "operator-token");
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("client_error"));
  privateFile(token, bearer);
  chmodSync(token, 0o640);
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("client_error"));
  expect(events()).toEqual([]);
});

test("sandbox state with permissive directory mode or a symlink is refused", async () => {
  listen();
  writeNode();
  const token = join(state, "token");
  privateFile(token, bearer);
  chmodSync(token, 0o600);
  chmodSync(state, 0o755);
  expect(await launch(runArgs()).result).toEqual(defer("client_error"));
  chmodSync(state, 0o700);
  renameSync(state, join(root, "moved-state"));
  symlinkSync(join(root, "moved-state"), state);
  expect(await launch(["sandbox", "release", lease.leaseId]).result).toEqual(defer("client_error"));
  expect(events()).toEqual([]);
});

test.each(["--node", "-n", "--context=x", "--cluster-config", ""])(
  "preserves tag %j and every child token on real bin entry",
  async (tag) => {
    listen();
    const result = await launch(runArgs({ tag, timeout: 7 })).result;
    expect(result).toEqual({
      rc: 0,
      stdout: "child out\n",
      stderr: "llamactl sandbox: CACHE_HIT 1\nchild err\n",
    });
    expect(entry("sandbox.acquire")).toMatchObject({
      method: "POST",
      auth: `Bearer ${bearer}`,
      url: "/trpc/sandbox.acquire",
      wire: JSON.stringify({
        client,
        kind: "check",
        class: "check-m",
        tag,
        ttlS: 900,
        priority: 3,
        preemptible: true,
        requirements: { bun: "1.4.3", repoKey: "test-repo" },
        waitMs: 5000,
      }),
    });
    const exec = entry("exec");
    expect(exec.request).toMatchObject({
      verb: "exec",
      args: {
        argv: [...argv],
        cwd: ".",
        env: { CHECK_MODE: "synthetic" },
        stdin: null,
        timeoutS: 7,
      },
    });
    expect(exec.wire).toBe(JSON.stringify(exec.request) + "\n");
    expect(exec.body).toBe("");
    expect(entry("sandbox.release").wire).toBe(
      JSON.stringify({ leaseId: lease.leaseId, outcome: { rc: 0, stage: "exec" } }),
    );
  },
);

test("syncs exact current and approved bytes, keeps output order, and removes temporary SSH files", async () => {
  listen();
  expect(await launch(runArgs(), {}, true).result).toEqual({
    rc: 0,
    stderr: "",
    stdout: "llamactl sandbox: CACHE_HIT 1\nchild out\nchild err\n",
  });
  expect(events().map(({ name }) => name)).toEqual([
    "sandbox.acquire",
    "keyscan",
    "hello",
    "sync-plan",
    "sync-apply",
    "prepare",
    "exec",
    "sandbox.release",
  ]);
  expect(entry("keyscan").args).toEqual(["-T", "5", "-p", "2222", "--", "127.0.0.1"]);
  const manifestRequest = entry("sync-plan").request;
  expect(manifestRequest?.verb).toBe("sync-plan");
  if (manifestRequest?.verb !== "sync-plan") {
    throw new Error("Missing sync plan");
  }
  expect(manifestRequest.args.manifest.map(({ path }) => path)).toEqual([
    "bun.lock",
    "extra",
    "package.json",
    "tracked",
  ]);
  expect(manifestRequest.args.manifest.at(-1)).toMatchObject({
    size: source.length,
    sha256: digest(source),
  });
  const sync = entry("sync-apply");
  const archive = Buffer.from(sync.body!, "base64");
  expect(sync.request).toMatchObject({ args: { planId: "plan", bytes: archive.length } });
  expect(command(["/usr/bin/tar", "-xOf", "-", "tracked"], root, archive)).toEqual(source);
  expect(command(["/usr/bin/tar", "-xOf", "-", "extra"], root, archive).toString()).toBe(
    "approved untracked\n",
  );
  expect(entry("prepare").request).toMatchObject({
    args: {
      lockfileDigest: digest(Buffer.from("synthetic lockfile\n")),
      bun: "1.4.3",
      gitContext: null,
    },
  });
  for (const event of events().filter(({ request }) => request !== undefined)) {
    expect(event).toMatchObject({ knownHosts, mode: 0o600, dirMode: 0o700 });
    expect(event.args).toContain(join(state, "id_ed25519"));
    expect(event.args).toContain("IdentityAgent=none");
    const path = event.args
      ?.find((arg) => arg.startsWith("UserKnownHostsFile="))
      ?.slice("UserKnownHostsFile=".length);
    expect(path).toBeDefined();
    expect(existsSync(path!)).toBe(false);
  }
  expect(readdirSync(state).toSorted()).toEqual([
    "client.json",
    "id_ed25519",
    "node.json",
    "token",
  ]);
});

test("forwards SIGTERM with the running exec ID and releases after the signal", async () => {
  listen();
  writeReply({ rc: 143, stdout: "began\n", stderr: "terminated\n", hold: true });
  const { proc, result } = launch(runArgs());
  try {
    const deadline = performance.now() + 5000;
    while (!events().some(({ name }) => name === "exec") && performance.now() < deadline) {
      await Bun.sleep(10);
    }
    const exec = entry("exec").request;
    proc.kill("SIGTERM");
    expect(await result).toEqual({
      rc: 143,
      stdout: "began\n",
      stderr: "llamactl sandbox: CACHE_HIT 1\nterminated\n",
    });
    if (exec?.verb !== "exec") {
      throw new Error("Missing exec request");
    }
    expect(entry("signal").request).toEqual({
      verb: "signal",
      execToken: exec.execToken,
      args: { execId: exec.args.execId, sig: "SIGTERM" },
    });
    expect(
      events()
        .slice(-3)
        .map(({ name }) => name),
    ).toEqual(["exec", "signal", "sandbox.release"]);
    expect(entry("sandbox.release").wire).toBe(
      JSON.stringify({ leaseId: lease.leaseId, outcome: { rc: 143, stage: "exec" } }),
    );
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
    await result;
  }
});

function fixture(id: string): Fixture {
  const row = EXIT_TABLE.find((candidate) => candidate.id === id);
  expect(row, id).toBeDefined();
  return row!;
}

const completedIds = [
  "ran-test-0",
  "ran-test-1",
  "ran-lint-0",
  "ran-lint-1",
  "ran-lint-2",
  "ran-any-2",
  "oos-test-2",
  "oos-lint-3",
  "oos-any-3",
  "bun-crash-133",
  "sigterm-143",
  "sigint-130-code",
  "rc-127-with-output",
  "rc-127-empty",
  "notrun-75-bare",
  "notrun-75-precedence",
  "timeout-no-marker",
  "timeout-marker-indented",
  "py-check-traceback",
  "py-open-failure-not-first",
  "py-nested-traceback-then-summary",
];

test.each(completedIds)("preserves the completed child exit and output for %s", async (id) => {
  listen();
  const row = fixture(id);
  const rc = row.rc!;
  const kind = row.argv_class === "any" ? "typecheck" : row.argv_class;
  writeReply({ rc, stdout: "child output\n", stderr: row.text });
  expect(await launch(runArgs({ kind, child: row.argv })).result).toEqual({
    rc,
    stdout: "child output\n",
    stderr: "llamactl sandbox: CACHE_HIT 1\n" + row.text,
  });
  expect(entry("sandbox.release").wire).toBe(
    JSON.stringify({ leaseId: lease.leaseId, outcome: { rc, stage: "exec" } }),
  );
});

test("preserves completed child 64 and 75 and neutralizes a child deferral marker", async () => {
  listen();
  writeReply({ rc: 64, stdout: "child usage\n", stderr: "child usage error\n", hit: false });
  expect(await launch(runArgs()).result).toEqual({
    rc: 64,
    stdout: "child usage\n",
    stderr: "llamactl sandbox: CACHE_HIT 0\nchild usage error\n",
  });
  writeFileSync(transcript, "");
  writeReply({ rc: 75, stdout: "", stderr: "llamactl sandbox: DEFER transport\n" });
  expect(await launch(runArgs()).result).toEqual({
    rc: 75,
    stdout: "",
    stderr: "llamactl sandbox: CACHE_HIT 1\n llamactl sandbox: DEFER transport\n",
  });
  expect(entry("sandbox.release").wire).toBe(
    JSON.stringify({ leaseId: lease.leaseId, outcome: { rc: 75, stage: "exec" } }),
  );
});

test.each(["v1-timeout-test", "v1-timeout-typecheck"])(
  "preserves the genuine remote timeout for %s",
  async (id) => {
    listen();
    const row = fixture(id);
    const body = row.text.split("sandbox-exec: ")[0]!;
    writeReply({ rc: 124, stdout: "", stderr: body, timedOut: true });
    const child = row.argv_class === "typecheck" ? ["bun", "tsc", "--noEmit"] : row.argv;
    expect(await launch(runArgs({ kind: row.argv_class, child })).result).toEqual({
      rc: 124,
      stdout: "",
      stderr: "llamactl sandbox: CACHE_HIT 1\n" + row.text,
    });
    expect(entry("sandbox.release").wire).toBe(
      JSON.stringify({ leaseId: lease.leaseId, outcome: { rc: 124, stage: "exec" } }),
    );
  },
);

test.each([
  ["v1-defer-pool", "PoolMemoryExhausted"],
  ["v1-defer-guard", "InferenceGuardClosed"],
])("surfaces node acquire refusal %s without opening the SSH plane", async (id, reason) => {
  listen(() => wrap({ ok: false, reason, detail: "test capacity" }));
  const row = fixture(id);
  const child = row.argv_class === "typecheck" ? ["bun", "tsc", "--noEmit"] : row.argv;
  expect(await launch(runArgs({ kind: row.argv_class, child })).result).toEqual({
    rc: 75,
    stdout: "",
    stderr: row.text,
  });
  expect(events().map(({ name }) => name)).toEqual(["sandbox.acquire"]);
});

test("a missing acquire route surfaces the pinned contract marker", async () => {
  listen(() =>
    Response.json(
      { error: { message: "missing", code: -32004, data: { code: "NOT_FOUND" } } },
      { status: 404 },
    ),
  );
  expect(await launch(runArgs()).result).toEqual({
    rc: 75,
    stdout: "",
    stderr: fixture("v1-defer-contract").text,
  });
  expect(events().map(({ name }) => name)).toEqual(["sandbox.acquire"]);
});

test("malformed exec framing defers and releases without inventing an outcome", async () => {
  listen();
  writeReply({ rc: 0, stdout: "", stderr: "bad trailer\n", raw: true });
  const result = await launch(runArgs()).result;
  expect(result).toEqual(defer("transport"));
  expect(fixture("v1-defer-transport").text.endsWith(result.stderr)).toBe(true);
  expect(entry("sandbox.release").wire).toBe(JSON.stringify({ leaseId: lease.leaseId }));
});

test("preemption is a deferral and releases the lease without a child outcome", async () => {
  listen();
  const { line, sshExit } = encodeDataPlaneError({
    code: "preempted",
    sshExit: 69,
    message: "test preemption",
  });
  writeReply({ rc: sshExit, stdout: "", stderr: line, raw: true });
  expect(await launch(runArgs()).result).toEqual({
    rc: 75,
    stdout: "",
    stderr: fixture("v1-defer-preempted").text,
  });
  expect(entry("sandbox.release").wire).toBe(JSON.stringify({ leaseId: lease.leaseId }));
});

test("diagnostics use tRPC GET queries in the configured scope and SDK release is silent", async () => {
  listen();
  expect(await launch(["sandbox", "offer"]).result).toEqual({
    rc: 0,
    stdout: JSON.stringify(offer) + "\n",
    stderr: "",
  });
  expect(await launch(["sandbox", "list"]).result).toEqual({
    rc: 0,
    stdout: JSON.stringify([lease]) + "\n",
    stderr: "",
  });
  expect(await launch(["sandbox", "release", lease.leaseId]).result).toEqual({
    rc: 0,
    stdout: "",
    stderr: "",
  });
  expect(events()).toEqual([
    {
      name: "sandbox.offer",
      url: "/trpc/sandbox.offer?input=%7B%7D",
      method: "GET",
      auth: `Bearer ${bearer}`,
      wire: "",
    },
    {
      name: "sandbox.list",
      url: "/trpc/sandbox.list?input=%7B%22client%22%3A%22test-client%22%7D",
      method: "GET",
      auth: `Bearer ${bearer}`,
      wire: "",
    },
    {
      name: "sandbox.release",
      url: "/trpc/sandbox.release",
      method: "POST",
      auth: `Bearer ${bearer}`,
      wire: '{"leaseId":"test-lease"}',
    },
  ]);
});

test("queries send no authenticated HTTP on a hostname mismatch or a pin mismatch", async () => {
  listen(standardReply, "wrong-host");
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
  expect(events()).toEqual([]);
  listen();
  writeNode({ ...node, spkiPin: pin(Buffer.from("unmatched public key")) });
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("transport"));
  expect(events()).toEqual([]);
  writeNode({ ...node, ca: undefined });
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("transport"));
  expect(events()).toEqual([]);
  writeNode();
  expect((await launch(["sandbox", "offer"]).result).rc).toBe(0);
  expect(events()).toHaveLength(1);
});

test("renews the active SDK lease before releasing its final outcome", async () => {
  const request = { kind: "check", class: "check-m" } as const;
  listen((name, wire, priorEvents) => {
    if (name === "sandbox.acquire") {
      return wrap(fromFixture(request, 12));
    }
    if (name === "sandbox.renew") {
      const execLogged = priorEvents.some((event) => event.name === "exec");
      const { expiresAt, execToken } = execLogged ? fromFixture(request) : fromFixture(request, 12);
      if (execLogged) {
        writeFileSync(join(root, "signal-seen"), "renewed");
      }
      return wrap({ ok: true, expiresAt, execToken });
    }
    return standardReply(name, wire);
  });
  writeReply({ rc: 0, stdout: "done\n", stderr: "", hold: true });
  expect(await launch(runArgs()).result).toEqual({
    rc: 0,
    stdout: "done\n",
    stderr: "llamactl sandbox: CACHE_HIT 1\n",
  });
  const observed = events();
  expect(observed.some(({ name }) => name === "sandbox.renew")).toBe(true);
  for (const event of observed) {
    if (event.name === "sandbox.renew") {
      expect(event).toMatchObject({
        method: "POST",
        auth: `Bearer ${bearer}`,
        url: "/trpc/sandbox.renew",
        wire: JSON.stringify({ leaseId: lease.leaseId, ttlS: 900 }),
      });
    }
  }
  expect(
    events()
      .slice(-2)
      .map(({ name }) => name),
  ).toEqual(["sandbox.renew", "sandbox.release"]);
}, 10_000);

test("queries refuse redirects and bypass environment proxies", async () => {
  let proxyRequests = 0;
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      proxyRequests++;
      return new Response("proxy", { status: 502 });
    },
  });
  servers.push(proxy);
  listen((name, wire) =>
    name === "sandbox.offer"
      ? new Response(null, { status: 307, headers: { Location: node.endpoint + "/unexpected" } })
      : standardReply(name, wire),
  );
  const proxyUrl = `http://127.0.0.1:${String(proxy.port)}`;
  const env = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "" };
  expect(await launch(["sandbox", "offer"], env).result).toEqual(defer("transport"));
  expect((await launch(["sandbox", "list"], env).result).rc).toBe(0);
  expect(proxyRequests).toBe(0);
  expect(events().map(({ name }) => name)).toEqual(["sandbox.offer", "sandbox.list"]);
});

test("queries refuse oversized, malformed and cross-client results", async () => {
  let response = (): Response => wrap([{ ...lease, client: "other-client" }]);
  listen(() => response());
  expect(await launch(["sandbox", "list"]).result).toEqual(defer("transport"));
  response = (): Response =>
    new Response(JSON.stringify({ result: { data: offer } }) + " ".repeat(1024 * 1024));
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
  response = (): Response => new Response('{"result":{"data":null,"data":{}}}');
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
  response = (): Response => wrap({ ...offer, cpuCount: "four" });
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
  response = (): Response => new Response("{");
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
});

test("the diagnostic deadline also bounds stalled response bodies", async () => {
  listen(
    () =>
      new Response(
        new ReadableStream({
          start(controller): void {
            controller.enqueue(new TextEncoder().encode('{"result":'));
          },
        }),
      ),
  );
  const start = performance.now();
  expect(await launch(["sandbox", "offer"]).result).toEqual(defer("transport"));
  const elapsed = performance.now() - start;
  expect(elapsed).toBeGreaterThan(4500);
  expect(elapsed).toBeLessThan(10_000);
  expect(events()).toHaveLength(1);
}, 12_000);

function recordArgs(path: string, options: Parameters<typeof runArgs>[0] = {}): string[] {
  const [verb, run, ...rest] = runArgs(options);
  return [verb!, run!, "--lease-record", path, ...rest];
}

function listing(state: Lease["state"], expiresAt: number): typeof standardReply {
  return (name, wire) =>
    name === "sandbox.list" ? wrap([{ ...lease, expiresAt, state }]) : standardReply(name, wire);
}

function grantedClass(): string {
  return (JSON.parse(entry("sandbox.acquire").wire!) as AcquireRequest).class;
}

test("a released lease is written to --lease-record with outcome released and nothing is written to stderr", async () => {
  listen(listing("released", 1_700_000_123));
  command(["/usr/bin/git", "rm", "-q", "-f", "--", "bun.lock"], repo);
  writeReply({
    rc: 0,
    stdout: "child out\n",
    stderr: "",
    need: ["extra", "package.json", "tracked"],
  });
  const record = join(root, "lease-record.json");
  expect(await launch(recordArgs(record)).result).toEqual({
    rc: 0,
    stdout: "child out\n",
    stderr: "",
  });
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
    v: 1,
    leases: [
      {
        lease_id: lease.leaseId,
        node: lease.node,
        class: grantedClass(),
        flavour: lease.flavour,
        expires_at: 1_700_000_123,
        outcome: "released",
        rc: 0,
      },
    ],
  });
  const names = events().map(({ name }) => name);
  expect(names.indexOf("sandbox.release")).toBeLessThan(names.indexOf("sandbox.list"));
  expect(entry("sandbox.list").url).toBe(
    "/trpc/sandbox.list?input=" + encodeURIComponent(JSON.stringify({ client })),
  );
});

test("a lease history past the 1 MiB diagnostic reply cap still records the run's lease", async () => {
  const history = Array.from({ length: 4000 }, (_, index) => ({
    ...lease,
    leaseId: `history-${String(index)}`,
    tag: "x".repeat(200),
    state: "released" as const,
  }));
  const listed = [
    ...history.slice(0, 2000),
    { ...lease, expiresAt: 1_700_000_789, state: "expired" as const },
    ...history.slice(2000),
  ];
  expect(JSON.stringify(listed).length).toBeGreaterThan(1024 * 1024);
  listen((name, wire) => (name === "sandbox.list" ? wrap(listed) : standardReply(name, wire)));
  const record = join(root, "lease-record.json");
  expect((await launch(recordArgs(record)).result).rc).toBe(0);
  expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
    v: 1,
    leases: [{ lease_id: lease.leaseId, expires_at: 1_700_000_789, outcome: "expired" }],
  });
});

test("a long lease history is still checked entry by entry", async () => {
  const record = join(root, "lease-record.json");
  const filler = Array.from({ length: 4000 }, (_, index) => ({
    ...lease,
    leaseId: `history-${String(index)}`,
    tag: "x".repeat(200),
    state: "released" as const,
  }));
  const target = { ...lease, expiresAt: 1, state: "released" as const };
  let listed: unknown[] = [
    ...filler,
    { ...lease, leaseId: "foreign", client: "other-client" },
    target,
  ];
  listen((name, wire) => (name === "sandbox.list" ? wrap(listed) : standardReply(name, wire)));
  const plain = await launch(runArgs()).result;
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  listed = [...filler, { ...target, leaseId: "malformed", state: "unknown" }, target];
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  listed = [...filler, target, target];
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  expect(existsSync(record)).toBe(false);
});

test("--lease-record is accepted at any option position before the child argv", async () => {
  listen(listing("released", 1_700_000_123));
  const record = join(root, "lease-record.json");
  const args = runArgs({ tag: "--lease-record" });
  const separator = args.indexOf("--");
  args.splice(separator, 0, "--lease-record", record);
  expect((await launch(args).result).rc).toBe(0);
  expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
    leases: [{ lease_id: lease.leaseId, outcome: "released" }],
  });
});

test("without --lease-record a run sends no list query and its output is unchanged", async () => {
  listen(listing("released", 1_700_000_123));
  const record = join(root, "lease-record.json");
  const recorded = await launch(recordArgs(record)).result;
  writeFileSync(transcript, "");
  const plain = await launch(runArgs()).result;
  expect(plain).toEqual(recorded);
  expect(events().map(({ name }) => name)).not.toContain("sandbox.list");
});

test.each([
  ["expired", { rc: 1, stdout: "", stderr: "child failed\n" }, { rc: 1 }],
  [
    "preempted",
    {
      rc: 69,
      stdout: "",
      stderr: encodeDataPlaneError({ code: "preempted", sshExit: 69, message: "test preemption" })
        .line,
      raw: true,
    },
    {},
  ],
] as const)(
  "a lease the node reports %s is recorded with that outcome and the exit unchanged",
  async (state, reply, rc) => {
    listen(listing(state, 1_700_000_456));
    writeReply(reply);
    const record = join(root, "lease-record.json");
    const plain = await launch(runArgs()).result;
    writeFileSync(transcript, "");
    expect(await launch(recordArgs(record)).result).toEqual(plain);
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
      v: 1,
      leases: [
        {
          lease_id: lease.leaseId,
          node: lease.node,
          class: grantedClass(),
          flavour: lease.flavour,
          expires_at: 1_700_000_456,
          outcome: state,
          ...rc,
        },
      ],
    });
  },
);

test("an existing --lease-record path is a usage error before anything runs", async () => {
  listen(listing("released", 1_700_000_123));
  const record = join(root, "lease-record.json");
  writeFileSync(record, "prior");
  const dangling = join(root, "dangling.json");
  symlinkSync(join(root, "absent-target"), dangling);
  const usage = { rc: 64, stdout: "", stderr: "" };
  expect(await launch(recordArgs(record)).result).toEqual(usage);
  expect(await launch(recordArgs(dangling)).result).toEqual(usage);
  expect(readFileSync(record, "utf8")).toBe("prior");
  expect(existsSync(join(root, "absent-target"))).toBe(false);
  expect(events()).toEqual([]);
});

test("a relative, missing, repeated or parentless --lease-record path is a usage error before anything runs", async () => {
  listen(listing("released", 1_700_000_123));
  const usage = { rc: 64, stdout: "", stderr: "" };
  expect(await launch(recordArgs("lease-record.json")).result).toEqual(usage);
  expect(await launch(recordArgs("")).result).toEqual(usage);
  expect(await launch(["sandbox", "run", "--lease-record"]).result).toEqual(usage);
  expect(await launch(recordArgs(join(root, "absent-dir", "lease-record.json"))).result).toEqual(
    usage,
  );
  const twice = recordArgs(join(root, "lease-record.json"));
  twice.splice(2, 0, "--lease-record", join(root, "other-record.json"));
  expect(await launch(twice).result).toEqual(usage);
  expect(existsSync(join(root, "lease-record.json"))).toBe(false);
  expect(existsSync(join(root, "other-record.json"))).toBe(false);
  expect(events()).toEqual([]);
});

test("a lease still active, unlisted or unreadable writes no record and keeps the exit", async () => {
  const record = join(root, "lease-record.json");
  let respond: typeof standardReply = listing("active", 1_700_000_123);
  listen((name, wire) => respond(name, wire));
  const plain = await launch(runArgs()).result;
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  respond = (name, wire): Response =>
    name === "sandbox.list" ? wrap([]) : standardReply(name, wire);
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  respond = (name, wire): Response =>
    name === "sandbox.list" ? new Response("{") : standardReply(name, wire);
  expect(await launch(recordArgs(record)).result).toEqual(plain);
  expect(existsSync(record)).toBe(false);
});

test("a refused acquire writes no record", async () => {
  const record = join(root, "lease-record.json");
  listen((name, wire) =>
    name === "sandbox.acquire"
      ? wrap({ ok: false, reason: "ConcurrencyCap", detail: "test refusal" })
      : standardReply(name, wire),
  );
  const result = await launch(recordArgs(record)).result;
  expect(result.rc).toBe(75);
  expect(existsSync(record)).toBe(false);
  expect(events().map(({ name }) => name)).toEqual(["sandbox.acquire"]);
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";

import { AGENT_COMPILE_FLAGS } from "../src/commands/artifacts.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const repo = resolve(import.meta.dirname, "../../..");
const entry = join(repo, "packages/cli/src/bin.ts");

test("the Cell helper check runs before the CLI module graph loads", () => {
  const source = ts.createSourceFile(entry, readFileSync(entry, "utf8"), ts.ScriptTarget.Latest);
  const statements = source.statements.map((statement) => statement.getText(source));
  expect(source.statements.filter(ts.isImportDeclaration)).toHaveLength(1);
  expect(statements[0]).toBe(
    'import { runCellHelperIfRequested } from "@cell/backends/helper-entry";',
  );
  expect(statements[1]).toBe("if (await runCellHelperIfRequested()) {\n  process.exit(0);\n}");
  expect(statements[2]).toEndWith('} = await import("./cli-modules.js");');

  const exports = readFileSync(join(repo, "packages/cli/src/cli-modules.ts"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"));
  expect(exports).not.toHaveLength(0);
  for (const line of exports) {
    expect(line).toMatch(/^export \{ [\w, ]+ \} from "\.\/[^"]+";$/);
  }
});

test("agent builds disable Bun dotenv and bunfig autoload", () => {
  expect(AGENT_COMPILE_FLAGS).toEqual([
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
  ]);
  for (const file of [".github/workflows/release-agent.yml", "tools/install-agent-macos.sh"]) {
    const lines = readFileSync(join(repo, file), "utf8")
      .split("\n")
      .map((line) => line.trim());
    const compile = lines.findIndex((line) => line.startsWith("bun build --compile"));
    expect(compile).toBeGreaterThanOrEqual(0);
    expect(lines.slice(compile + 1, compile + 3)).toEqual(
      AGENT_COMPILE_FLAGS.map((flag) => flag + " \\"),
    );
  }
});

describe("compiled agent", () => {
  let dir: string;
  let agent: string;
  let cwd: string;
  let home: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "llamactl-cell-helper-"));
    agent = join(dir, "agent");
    const build = Bun.spawnSync(
      [process.execPath, "build", "--compile", ...AGENT_COMPILE_FLAGS, entry, "--outfile", agent],
      { cwd: repo, timeout: 230000 },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    cwd = join(dir, "cwd");
    home = join(dir, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(cwd, "preload.ts"), 'await Bun.write("PRELOADED", "loaded");\n');
  }, 240000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("dispatches an invalid helper kind without Bun preloads or CLI side effects", () => {
    const result = Bun.spawnSync([agent, "__cell-helper", "1", "not-a-kind"], {
      cwd,
      env: { HOME: home, PATH: process.env["PATH"] },
      timeout: 10000,
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(2);
    expect(stderr).toContain("unknown cell helper kind");
    for (const output of [result.stdout.toString(), stderr]) {
      expect(output).not.toContain("Unknown command");
      expect(output).not.toContain("llamactl — local-first toolkit for running llama.cpp");
    }
    expect(existsSync(join(cwd, "PRELOADED"))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  }, 240000);

  test("rejects the wrong helper protocol and still handles --version", () => {
    const options = { cwd, env: { HOME: home, PATH: process.env["PATH"] }, timeout: 10000 };
    const mismatch = Bun.spawnSync([agent, "__cell-helper", "0", "workspace"], options);
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stderr.toString()).toContain("cell helper protocol mismatch");

    const version = Bun.spawnSync([agent, "--version"], options);
    expect(version.exitCode, version.stderr.toString()).toBe(0);
    expect(version.stdout.toString()).toStartWith("llamactl ");
  }, 240000);

  // Kills: default-execpath
  test("the default helper entry resolves to the running compiled binary", () => {
    const probeEntry = join(dir, "probe.ts");
    const helperEntry = join(repo, "packages/remote/src/sandbox/helper-entry.ts");
    const probe = join(realpathSync(dir), "probe");
    writeFileSync(
      probeEntry,
      `import { resolveHelperEntry } from ${JSON.stringify(helperEntry)};
if (Bun.argv[2] === "--helper-entry") {
  console.log(JSON.stringify(resolveHelperEntry(undefined)));
}
`,
    );
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        ...AGENT_COMPILE_FLAGS,
        probeEntry,
        "--outfile",
        probe,
      ],
      { cwd: repo, timeout: 230000 },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    const result = Bun.spawnSync([probe, "--helper-entry"], {
      cwd,
      env: { HOME: home, PATH: process.env["PATH"] },
      timeout: 10000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString().trim()).toBe(JSON.stringify({ executable: probe }));
  }, 240000);
});

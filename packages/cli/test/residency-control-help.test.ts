import type { NodeClient } from "@llamactl/remote";

import { expect, mock, spyOn, test } from "bun:test";

import { runResidency } from "../src/commands/residency.js";

type HelpCase = {
  name: string;
  args: string[];
};

const HELP_CASES: readonly HelpCase[] = [
  { name: "load --help", args: ["load", "--help"] },
  { name: "unload --help", args: ["unload", "--help"] },
  { name: "load -h", args: ["load", "-h"] },
  {
    name: "unload --help after the positional and flags",
    args: ["unload", "wl-1", "--node", "gpu1", "--help"],
  },
  {
    name: "load -h after a wet invocation",
    args: ["load", "wl-1", "--execute", "--yes", "--node", "gpu1", "-h"],
  },
];

type HelpResult = {
  code: number;
  stdout: string;
  stderr: string;
  getNodeClientByName: ReturnType<typeof mock<() => NodeClient>>;
};

async function invokeResidency(args: string[]): Promise<HelpResult> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const getNodeClientByName = mock((): NodeClient => {
    throw new Error("unexpected dispatch");
  });
  const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  });
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  try {
    const code = await runResidency(args, { getNodeClientByName });
    return {
      code,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      getNodeClientByName,
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

for (const { name, args } of HELP_CASES) {
  test(`residency ${name} prints usage without dispatching`, async () => {
    const result = await invokeResidency(args);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("load <workload> --node <name>");
    expect(result.stdout).toContain("unload <workload> --node <name>");
    expect(result.stderr).toBe("");
    expect(result.getNodeClientByName).not.toHaveBeenCalled();
  });
}

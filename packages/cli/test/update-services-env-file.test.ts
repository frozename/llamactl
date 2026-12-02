// Part of #806: parseEnvFile follows systemd's EnvironmentFile grammar so KillMode/engine-scope guards see continued values
import { describe, expect, test } from "bun:test";

import type { ExecResult } from "../src/commands/update/deps.js";

import { parseEnvFile, systemdManager } from "../src/commands/update/services.js";

describe("parseEnvFile systemd EnvironmentFile grammar (#806)", () => {
  test("P1: continuation before the value", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE=\\\noff\n")["LLAMACTL_ENGINE_SCOPE"]).toBe("off");
  });

  test("P2: continuation mid-value", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE=of\\\nf\n")["LLAMACTL_ENGINE_SCOPE"]).toBe("off");
  });

  test("P3: double-quoted continuation", () => {
    expect(parseEnvFile('LLAMACTL_ENGINE_SCOPE="of\\\nf"\n')["LLAMACTL_ENGINE_SCOPE"]).toBe("off");
  });

  test("P4: a later line still parses after a continuation", () => {
    expect(parseEnvFile("A=1\\\n2\nB=3\n")).toEqual({ A: "12", B: "3" });
  });

  test("P5: the last assignment wins across a continuation", () => {
    expect(
      parseEnvFile("LLAMACTL_ENGINE_SCOPE=off\nLLAMACTL_ENGINE_SCOPE=\\\non\n")[
        "LLAMACTL_ENGINE_SCOPE"
      ],
    ).toBe("on");
  });

  test("P6: unquoted backslash escape", () => {
    expect(parseEnvFile("A=o\\ff\n")["A"]).toBe("off");
  });

  test("P7: escaped backslash is not a continuation", () => {
    expect(parseEnvFile("A=x\\\\\nB=2\n")).toEqual({ A: "x\\", B: "2" });
  });

  test("P8: continuation at EOF with no trailing newline", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE=of\\")["LLAMACTL_ENGINE_SCOPE"]).toBe("of");
  });

  test("P9: double-quote escapes", () => {
    expect(parseEnvFile('A="x\\"y"\n')["A"]).toBe('x"y');
    expect(parseEnvFile('C="a\\$b"\n')["C"]).toBe("a$b");
  });

  test("P10: a double-quoted value spans lines", () => {
    const parsed = parseEnvFile('A="first\nLLAMACTL_ENGINE_SCOPE=off\n"\n');
    expect(parsed["A"]).toBe("first\nLLAMACTL_ENGINE_SCOPE=off\n");
    expect(parsed["LLAMACTL_ENGINE_SCOPE"]).toBeUndefined();
  });

  test("P11: a single-quoted value is literal and spans lines", () => {
    expect(parseEnvFile("A='of\\\nf'\n")["A"]).toBe("of\\\nf");
  });

  test("P12: an empty line right after a continuation ends the value", () => {
    expect(parseEnvFile("A=x\\\n\nB=1\n")).toEqual({ A: "x", B: "1" });
  });

  test("P13: whitespace before an unquoted backslash escape is not trimmed", () => {
    // systemd resets last_value_whitespace on the backslash, so the space before
    // it and the escaped space after it both survive the trailing-space strip.
    expect(parseEnvFile("A=x \\ \n")["A"]).toBe("x  ");
  });

  test("P14: a space before a continuation then an empty line is kept", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE=off \\\n\nB=1\n")).toEqual({
      LLAMACTL_ENGINE_SCOPE: "off ",
      B: "1",
    });
  });

  test("G1: the existing fixture still parses", () => {
    expect(parseEnvFile("# c\nA=1\nexport B='x y'\n\nC=\"q\"\n; ini comment\nbad line\n")).toEqual({
      A: "1",
      B: "x y",
      C: "q",
    });
  });

  test("G2: a comment ending in a backslash does not swallow the next line", () => {
    expect(parseEnvFile("# note \\\nLLAMACTL_ENGINE_SCOPE=off\n")["LLAMACTL_ENGINE_SCOPE"]).toBe(
      "off",
    );
  });

  test("G3: spaces around = and trailing spaces", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE = off   \n")["LLAMACTL_ENGINE_SCOPE"]).toBe("off");
  });

  test("G4: an inline # is part of an unquoted value", () => {
    expect(parseEnvFile("A=off # c\n")["A"]).toBe("off # c");
  });

  test("G5: whitespace inside double quotes is kept", () => {
    expect(parseEnvFile('A=" off "\n')["A"]).toBe(" off ");
  });

  test("G6: no case folding", () => {
    expect(parseEnvFile("LLAMACTL_ENGINE_SCOPE=OFF\n")["LLAMACTL_ENGINE_SCOPE"]).toBe("OFF");
  });

  test("G7: CRLF lines", () => {
    expect(parseEnvFile("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });

  test("G8: a single-quoted backslash stays literal", () => {
    expect(parseEnvFile("A='x\\y'\n")["A"]).toBe("x\\y");
  });

  test("G9: an empty key is skipped", () => {
    expect(parseEnvFile("=x\nA=1\n")).toEqual({ A: "1" });
  });
});

describe("systemdManager env from a continued EnvironmentFile (#806)", () => {
  test("U1: describe sees the continued LLAMACTL_ENGINE_SCOPE value", async () => {
    const exec = (argv: readonly string[]): Promise<ExecResult> => {
      if (argv[2] === "show") {
        return Promise.resolve({
          code: 0,
          stdout:
            "Id=llamactl-agent.service\n" +
            "LoadState=loaded\n" +
            "ActiveState=active\n" +
            "MainPID=100\n" +
            "ControlGroup=/user.slice/a/llamactl-agent.service\n" +
            "KillMode=mixed\n" +
            "EnvironmentFiles=/srv/agent.env (ignore_errors=no)",
          stderr: "",
        });
      }
      if (argv[2] === "cat") {
        return Promise.resolve({ code: 0, stdout: "[Service]\n", stderr: "" });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: "" });
    };
    const readFile = (path: string): string | null =>
      path === "/srv/agent.env" ? "LLAMACTL_ENGINE_SCOPE=\\\noff\n" : null;

    const svc = await systemdManager(exec, readFile).describe(
      "agent",
      "llamactl-agent.service",
      false,
    );

    expect(svc.env["LLAMACTL_ENGINE_SCOPE"]).toBe("off");
  });
});

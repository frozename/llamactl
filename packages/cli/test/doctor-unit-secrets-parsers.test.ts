import { describe, expect, test } from "bun:test";

import { plistEnvKeys, systemdEnvKeys } from "../src/commands/doctor-unit-secrets.js";

/**
 * Direct pins for the two pure parsers behind the `doctor [secrets]`
 * unit-file scan (#289): `plistEnvKeys` pulls the env key NAMES out of a
 * launchd plist's `EnvironmentVariables` dict, `systemdEnvKeys` pulls the
 * env key NAMES out of the `Environment=` lines of a unit's [Service]
 * section. Only names ever leave these functions, so the fixtures use fake
 * key names and filler values (x, 1, v, /bin, /etc/x).
 */

function unitText(...lines: string[]): string {
  return lines.join("\n");
}

describe("plistEnvKeys EnvironmentVariables parsing (#289)", () => {
  test("P1 keys are the <key> names of the dict, trimmed and in document order", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.llamactl.node-agent</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/bin</string><key>LLAMACTL_DEMO_HOME</key><string>/etc/x</string>
    <key>  LLAMACTL_DEMO_TOKEN  </key><string>x</string>
  </dict>
</dict>
</plist>
`;

    expect(plistEnvKeys(xml)).toEqual(["PATH", "LLAMACTL_DEMO_HOME", "LLAMACTL_DEMO_TOKEN"]);
  });

  test("P2 a plist without an EnvironmentVariables dict yields no keys", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.llamactl.node-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin</string>
    <string>x</string>
  </array>
  <key>StandardOutPath</key><string>/etc/x</string>
</dict>
</plist>
`;

    expect(plistEnvKeys(xml)).toEqual([]);
  });

  test("P3 an EnvironmentVariables marker with no dict after it yields no keys", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.llamactl.node-agent</string>
  <key>EnvironmentVariables</key><string>x</string>
</dict>
</plist>
`;

    expect(plistEnvKeys(xml)).toEqual([]);
  });

  test("P4 the body ends at the dict's own close and runs to EOF when unterminated", () => {
    const closed = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.llamactl.node-agent</string>
  <key>TaskSlots</key>
  <dict>
    <key>LLAMACTL_EARLY_TOKEN</key><string>1</string>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LLAMACTL_DEMO_ONE</key><string>x</string>
  </dict>
  <key>TaskSlotsCopy</key>
  <dict>
    <key>LLAMACTL_LATE_TOKEN</key><string>v</string>
  </dict>
</dict>
</plist>
`;
    const unterminated = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LLAMACTL_DEMO_ONE</key><string>x</string>
    <key>LLAMACTL_DEMO_TWO</key><string>1</string>
`;

    expect(plistEnvKeys(closed)).toEqual(["LLAMACTL_DEMO_ONE"]);
    expect(plistEnvKeys(unterminated)).toEqual(["LLAMACTL_DEMO_ONE", "LLAMACTL_DEMO_TWO"]);
  });
});

describe("systemdEnvKeys Environment= parsing (#289)", () => {
  test("S1 keys come from Environment= lines in [Service] only", () => {
    const text = unitText(
      "[Unit]",
      "Description=llamactl demo unit",
      "Environment=LLAMACTL_UNIT_ONLY=x",
      "",
      "[Service]",
      "ExecStart=/bin/llamactl agent serve",
      "Environment=LLAMACTL_DEMO_ONE=1",
      "Environment=LLAMACTL_DEMO_TWO=v",
      "",
      "[Services]",
      "Environment=LLAMACTL_FOREIGN=1",
      "",
      "[service]",
      "Environment=LLAMACTL_LOWER=1",
      "",
      "[Install]",
      "WantedBy=default.target",
      "Environment=LLAMACTL_INSTALL_ONLY=x",
    );

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_ONE", "LLAMACTL_DEMO_TWO"]);
  });

  test("S2 only the exact Environment directive names a key, and the name is case-sensitive", () => {
    const text = unitText(
      "[Service]",
      "Environment =LLAMACTL_DEMO_SPACED=1",
      "Environment=LLAMACTL_DEMO_PLAIN=1",
      "EnvironmentFile=/etc/x",
      "EnvironmentExtras=LLAMACTL_LEAK=1",
      "environment=LLAMACTL_LOWER=1",
      "ExecStart=/bin/x",
    );

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_SPACED", "LLAMACTL_DEMO_PLAIN"]);
  });

  test("S3 one line assigns several keys separated by spaces, runs of spaces and tabs", () => {
    const text = unitText(
      "[Service]",
      "Environment=LLAMACTL_DEMO_A=1 LLAMACTL_DEMO_B=2",
      "Environment=LLAMACTL_DEMO_C=3    LLAMACTL_DEMO_D=4",
      "Environment=LLAMACTL_DEMO_E=5\tLLAMACTL_DEMO_F=6",
    );

    expect(systemdEnvKeys(text)).toEqual([
      "LLAMACTL_DEMO_A",
      "LLAMACTL_DEMO_B",
      "LLAMACTL_DEMO_C",
      "LLAMACTL_DEMO_D",
      "LLAMACTL_DEMO_E",
      "LLAMACTL_DEMO_F",
    ]);
  });

  test("S4 double quotes keep one assignment together across spaces", () => {
    const text = unitText(
      "[Service]",
      'Environment="LLAMACTL_DEMO_A=x y" LLAMACTL_DEMO_B=1',
      'Environment="LLAMACTL_DEMO_C=x  y"',
    );

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_A", "LLAMACTL_DEMO_B", "LLAMACTL_DEMO_C"]);
  });

  test("S5 single quotes group too and a quoted word without = names nothing", () => {
    const text = unitText(
      "[Service]",
      "Environment='LLAMACTL_DEMO_A=x y' LLAMACTL_DEMO_B=1",
      'Environment="" LLAMACTL_DEMO_C=1',
    );

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_A", "LLAMACTL_DEMO_B", "LLAMACTL_DEMO_C"]);
  });

  test("S6 the key is the text before the first = and words without one name nothing", () => {
    const text = unitText(
      "[Service]",
      "Environment=LLAMACTL_DEMO_PLAIN /bin LLAMACTL_DEMO_EMPTY= /etc/x=1 =orphan",
    );

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_EMPTY", "/etc/x"]);
  });

  test("S7 CRLF endings and indented lines parse; commented assignments do not", () => {
    const text = [
      "[Service]",
      "",
      "  #Environment=LLAMACTL_HASH=x",
      ";Environment=LLAMACTL_SEMI=1",
      "\tEnvironment=LLAMACTL_DEMO_TABBED=1",
      "    Environment=LLAMACTL_DEMO_INDENTED=v   ",
      "",
    ].join("\r\n");

    expect(systemdEnvKeys(text)).toEqual(["LLAMACTL_DEMO_TABBED", "LLAMACTL_DEMO_INDENTED"]);
  });
});

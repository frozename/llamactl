import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSecretResolver } from "../../src/config/secret.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-secret-edges-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("keychain refs split service/account at the first slash", () => {
  const calls: [string, string][] = [];
  const resolver = createSecretResolver({
    env: {},
    hostPlatform: "darwin",
    runSecurityCli: (service, account) => {
      calls.push([service, account]);
      return `  pw-for-${service}  `;
    },
  });

  test("account may contain slashes — split happens at the first one only", () => {
    expect(resolver.resolve("keychain:svc/sub/account")).toBe("pw-for-svc");
    expect(calls.at(-1)).toEqual(["svc", "sub/account"]);
  });

  test("plain service/account passes both segments through verbatim", () => {
    expect(resolver.resolve("keychain:my-service/my account")).toBe("pw-for-my-service");
    expect(calls.at(-1)).toEqual(["my-service", "my account"]);
  });

  test("missing slash throws and never shells out", () => {
    const before = calls.length;
    expect(() => resolver.resolve("keychain:no-slash-here")).toThrow(/missing '\/account'/);
    expect(calls.length).toBe(before);
  });

  test("empty service or account segment throws", () => {
    expect(() => resolver.resolve("keychain:/only-account")).toThrow(/empty service or account/);
    expect(() => resolver.resolve("keychain:svc/")).toThrow(/empty service or account/);
  });

  test("empty body throws", () => {
    expect(() => resolver.resolve("keychain:")).toThrow(/empty service\/account/);
  });

  test("non-darwin host throws without shelling out", () => {
    const linux = createSecretResolver({
      env: {},
      hostPlatform: "linux",
      runSecurityCli: () => {
        throw new Error("should not be called");
      },
    });
    expect(() => linux.resolve("keychain:svc/acct")).toThrow(/requires macOS/);
  });
});

describe("tilde expansion honours env HOME and only leading ~", () => {
  test("~/path and file:~/path expand via env HOME, not the real home", () => {
    writeFileSync(join(tmp, "token"), "  from-fake-home\n");
    const resolver = createSecretResolver({ env: { HOME: tmp } });
    expect(resolver.resolve("~/token")).toBe("from-fake-home");
    expect(resolver.resolve("file:~/token")).toBe("from-fake-home");
  });

  test("~user paths are NOT expanded even when HOME holds a matching file", () => {
    writeFileSync(join(tmp, "victim"), "must-not-be-read");
    const resolver = createSecretResolver({ env: { HOME: tmp } });
    expect(() => resolver.resolve("~root/victim")).toThrow(/does not exist/);
  });

  test("tilde in the middle of a path stays literal", () => {
    writeFileSync(join(tmp, "~"), "nope");
    writeFileSync(join(tmp, "mid"), "nope");
    const resolver = createSecretResolver({ env: { HOME: tmp } });
    expect(() => resolver.resolve("file:mid/~/x")).toThrow(/does not exist/);
  });

  test("absolute paths are used as-is", () => {
    const abs = join(tmp, "abs-token");
    writeFileSync(abs, "abs-value\n");
    const resolver = createSecretResolver({ env: {} });
    expect(resolver.resolve(abs)).toBe("abs-value");
  });
});

describe("failure messages are redaction-safe", () => {
  test("keychain CLI stderr is never echoed", () => {
    const resolver = createSecretResolver({
      env: {},
      hostPlatform: "darwin",
      runSecurityCli: () => {
        throw new Error("security: item could not be found; leaked-hint passcode=12345");
      },
    });
    let message = "";
    try {
      resolver.resolve("keychain:svc/acct");
      throw new Error("expected resolve to throw");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/keychain lookup failed for service='svc' account='acct'/);
    expect(message).not.toMatch(/12345|could not be found|leaked-hint/);
  });

  test("env miss reports only the variable name", () => {
    const resolver = createSecretResolver({ env: {} });
    expect(() => resolver.resolve("env:LLAMACTL_SECRET_EDGES_UNSET")).toThrow(
      /env var 'LLAMACTL_SECRET_EDGES_UNSET' is not set/,
    );
  });

  test("env var set to empty string counts as unset", () => {
    const resolver = createSecretResolver({ env: { EMPTY: "" } });
    expect(() => resolver.resolve("$EMPTY")).toThrow(/is not set/);
  });
});

// Part of #335: pins the residency profile mutation wire schemas.
import { describe, expect, test } from "bun:test";

import {
  MANAGED_PROFILE_APPLY_PROCEDURE,
  MANAGED_PROFILE_APPLY_TIMEOUT_MS,
  MANAGED_PROFILE_PROTOCOL_VERSION,
  MANAGED_PROFILE_RESERVATION_MAX_MS,
  MANAGED_PROFILE_RESERVED_APPLY_PROCEDURE,
  managedProfileMutationSchema,
  profileMutationSchema,
  reservedProfileMutationSchema,
  RESIDENCY_APPLY_PROFILE_TOOL,
  residencyApplyProfileToolInput,
} from "../../src/residency/profile-protocol.js";

type IssueLike = { code: string; path: readonly PropertyKey[] };
type Rejection = { success: false; error: { issues: readonly IssueLike[] } };
type ParseOutcome = { success: true } | Rejection;

const reserved = {
  version: 1,
  node: "n",
  from: "a",
  to: "b",
  expectedOperationId: "op",
  deadlineMs: 5,
  confirm: true,
} as const;

// Rejections are matched on {code, path} only: zod message text is not part of
// the wire contract this file pins.
function rejectedCodePaths(
  result: ParseOutcome,
  label: string,
): [string, readonly PropertyKey[]][] {
  expect(result.success).toBe(false);
  if (result.success) {
    throw new Error(`expected ${label} to be rejected`);
  }
  return result.error.issues.map((issue) => [issue.code, issue.path]);
}

describe("residency profile protocol constants", () => {
  test("tool name, procedure names, protocol version and budgets are pinned", () => {
    expect(RESIDENCY_APPLY_PROFILE_TOOL).toBe("llamactl.residency.applyProfile");
    expect(MANAGED_PROFILE_PROTOCOL_VERSION).toBe(1);
    expect(MANAGED_PROFILE_APPLY_PROCEDURE).toBe("residencyApplyManagedProfile");
    expect(MANAGED_PROFILE_RESERVED_APPLY_PROCEDURE).toBe("residencyApplyManagedProfileReserved");
    expect(MANAGED_PROFILE_APPLY_TIMEOUT_MS).toBe(600_000);
    expect(MANAGED_PROFILE_RESERVATION_MAX_MS).toBe(30_000);
  });
});

describe("profileMutationSchema", () => {
  test("applies dryRun/confirm defaults and leaves from absent", () => {
    const result = profileMutationSchema.safeParse({ node: "n", to: "b" });
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected a minimal mutation to parse");
    }
    expect(result.data).toEqual({ node: "n", to: "b", dryRun: true, confirm: false });
    expect("from" in result.data).toBe(false);
  });

  test("strips unknown keys instead of refusing them", () => {
    const result = profileMutationSchema.safeParse({ node: "n", to: "b", extra: 1 });
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected unknown keys to be stripped");
    }
    expect("extra" in result.data).toBe(false);
    expect(result.data).toEqual({ node: "n", to: "b", dryRun: true, confirm: false });
  });

  test("requires non-empty node, to and from", () => {
    expect(
      rejectedCodePaths(profileMutationSchema.safeParse({ node: "", to: "b" }), "empty node"),
    ).toEqual([["too_small", ["node"]]]);
    expect(
      rejectedCodePaths(profileMutationSchema.safeParse({ node: "n", to: "" }), "empty to"),
    ).toEqual([["too_small", ["to"]]]);
    expect(profileMutationSchema.safeParse({ node: "n", to: "b", from: "a" }).success).toBe(true);
    expect(
      rejectedCodePaths(
        profileMutationSchema.safeParse({ node: "n", to: "b", from: "" }),
        "empty from",
      ),
    ).toEqual([["too_small", ["from"]]]);
  });
});

describe("managedProfileMutationSchema", () => {
  test("carries the plain defaults with the protocol version", () => {
    const result = managedProfileMutationSchema.safeParse({ node: "n", to: "b", version: 1 });
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected a versioned mutation to parse");
    }
    expect(result.data).toEqual({ node: "n", to: "b", dryRun: true, confirm: false, version: 1 });
  });

  test("requires exactly the pinned protocol version", () => {
    expect(
      rejectedCodePaths(
        managedProfileMutationSchema.safeParse({ node: "n", to: "b" }),
        "missing version",
      ),
    ).toEqual([["invalid_value", ["version"]]]);
    expect(
      rejectedCodePaths(
        managedProfileMutationSchema.safeParse({ node: "n", to: "b", version: 2 }),
        "version 2",
      ),
    ).toEqual([["invalid_value", ["version"]]]);
  });

  test("is strict, unlike the plain mutation schema", () => {
    expect(
      rejectedCodePaths(
        managedProfileMutationSchema.safeParse({ node: "n", to: "b", version: 1, managed: true }),
        "unknown managed key",
      ),
    ).toEqual([["unrecognized_keys", []]]);
  });
});

describe("reservedProfileMutationSchema", () => {
  test("passes a complete reservation through unchanged", () => {
    const result = reservedProfileMutationSchema.safeParse(reserved);
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected a complete reservation to parse");
    }
    expect(result.data).toEqual(reserved);
  });

  test("requires the confirm literal true", () => {
    expect(
      rejectedCodePaths(
        reservedProfileMutationSchema.safeParse({ ...reserved, confirm: false }),
        "confirm false",
      ),
    ).toEqual([["invalid_value", ["confirm"]]]);

    const { confirm: _omittedConfirm, ...withoutConfirm } = reserved;
    expect(
      rejectedCodePaths(reservedProfileMutationSchema.safeParse(withoutConfirm), "omitted confirm"),
    ).toEqual([["invalid_value", ["confirm"]]]);
  });

  const boundedStrings = [
    ["node", 128],
    ["expectedOperationId", 128],
    ["from", 256],
    ["to", 256],
  ] as const;

  for (const [field, max] of boundedStrings) {
    test(`bounds ${field} to 1..${String(max)} characters`, () => {
      expect(
        reservedProfileMutationSchema.safeParse({ ...reserved, [field]: "x".repeat(max) }).success,
      ).toBe(true);
      expect(
        rejectedCodePaths(
          reservedProfileMutationSchema.safeParse({ ...reserved, [field]: "x".repeat(max + 1) }),
          `${field} over ${String(max)}`,
        ),
      ).toEqual([["too_big", [field]]]);
      expect(
        rejectedCodePaths(
          reservedProfileMutationSchema.safeParse({ ...reserved, [field]: "" }),
          `empty ${field}`,
        ),
      ).toEqual([["too_small", [field]]]);
    });

    test(`requires ${field}`, () => {
      const withoutField = Object.fromEntries(
        Object.entries(reserved).filter(([key]) => key !== field),
      );
      expect(
        rejectedCodePaths(
          reservedProfileMutationSchema.safeParse(withoutField),
          `omitted ${field}`,
        ),
      ).toEqual([["invalid_type", [field]]]);
    });
  }

  test("requires a positive integer deadlineMs", () => {
    expect(
      rejectedCodePaths(
        reservedProfileMutationSchema.safeParse({ ...reserved, deadlineMs: 0 }),
        "zero deadline",
      ),
    ).toEqual([["too_small", ["deadlineMs"]]]);
    expect(
      rejectedCodePaths(
        reservedProfileMutationSchema.safeParse({ ...reserved, deadlineMs: 1.5 }),
        "fractional deadline",
      ),
    ).toEqual([["invalid_type", ["deadlineMs"]]]);
  });

  test("has no dryRun field on the reserved apply", () => {
    expect(
      rejectedCodePaths(
        reservedProfileMutationSchema.safeParse({ ...reserved, dryRun: false }),
        "dryRun key",
      ),
    ).toEqual([["unrecognized_keys", []]]);
  });
});

describe("residencyApplyProfileToolInput", () => {
  test("defaults managed false alongside the plain defaults", () => {
    const result = residencyApplyProfileToolInput.safeParse({ node: "n", to: "b" });
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("expected a minimal tool input to parse");
    }
    expect(result.data).toEqual({
      node: "n",
      to: "b",
      dryRun: true,
      confirm: false,
      managed: false,
    });
  });

  test("refuses a version key on the unmanaged tool input", () => {
    expect(
      rejectedCodePaths(
        residencyApplyProfileToolInput.safeParse({ node: "n", to: "b", version: 1 }),
        "version key",
      ),
    ).toEqual([["unrecognized_keys", []]]);
  });

  test("describes the managed flag for the tool catalog", () => {
    expect(residencyApplyProfileToolInput.shape.managed.description).toBe(
      "Require the named owner's managed profile protocol.",
    );
  });
});

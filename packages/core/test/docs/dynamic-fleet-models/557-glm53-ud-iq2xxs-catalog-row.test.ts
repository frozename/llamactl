// Part of #557
import { describe, expect, test } from "bun:test";

import { doc, flat, sectionBody } from "./helpers.js";

describe("#557 glm53-flash-ud-iq2xxs catalog-row doc", () => {
  test("eval record names the backing row and drops the missing-row TODO", () => {
    const evalRecord = sectionBody(/^## GLM-5\.3-Flash z13 eval record/);
    expect(evalRecord).toBeDefined();
    expect(doc).toContain("## GLM-5.3-Flash z13 eval record");

    const body = flat(evalRecord ?? "");
    expect(body).toContain("`glm53-flash-ud-iq2xxs`");
    expect(body).not.toContain("has no catalog row yet");
    expect(body).not.toContain("TODO(#557)");
    expect(body).toContain("`glm53-flash-aj-iq2xxs`");
  });

  test("z13-large-gpu rows section counts nine rows and includes the UD row", () => {
    const rows = sectionBody(/^### The z13-large-gpu builtin rows/);
    expect(rows).toBeDefined();

    const body = rows ?? "";
    const flattened = flat(body);
    expect(flattened).toContain("Nine builtin catalog rows");
    expect(flattened).toContain("All nine are");
    expect(flattened).not.toContain("Eight builtin catalog rows");
    expect(
      body
        .split("\n")
        .some(
          (line) =>
            line.startsWith("| `glm53-flash-ud-iq2xxs`") &&
            line.includes("availability not declared"),
        ),
    ).toBe(true);
  });
});

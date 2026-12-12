import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { runCellHelperIfRequested } from "@cell/backends/helper-entry";
import { createNodeService } from "@cell/node";
import { createExchangeConnect, runClient } from "@cell/sdk";

test("resolves the public cell exports from the workspace", async () => {
  expect(typeof createNodeService).toBe("function");
  expect(typeof runClient).toBe("function");
  expect(typeof createExchangeConnect).toBe("function");
  expect(typeof runCellHelperIfRequested).toBe("function");
  expect(await runCellHelperIfRequested(["bun", "x", "not-a-helper"])).toBe(false);
});

test("cell and llamactl resolve the same Zod installation", () => {
  const root = resolve(import.meta.dir, "../../../..");
  const cellZod = realpathSync(
    Bun.resolveSync("zod", resolve(root, "vendor/cell/packages/contract")),
  );
  const llamactlZod = realpathSync(Bun.resolveSync("zod", resolve(root, "packages/core")));
  expect(cellZod).toBe(llamactlZod);
  expect(cellZod).toContain("zod@4.6.6");
});

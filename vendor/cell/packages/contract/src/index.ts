import exitTable from "../fixtures/sandbox-v1/exit-table.json" with { type: "json" };

/** The sandbox contract version this package implements. Changing the contract requires a bump. */
export const CONTRACT_VERSION = "v1";

/** Maximum bytes in a sync or import/export body and its expanded file contents. */
export const MAX_TRANSFER_BYTES = 512 * 1024 * 1024;

export type ContractVersion = typeof CONTRACT_VERSION;

/** Isolation flavours a node can offer. Each one maps to exactly one backend directory. */
export const FLAVOURS = ["linux-container", "darwin-native", "linux-guest", "darwin-vm"] as const;

export type Flavour = (typeof FLAVOURS)[number];

export function isContractVersion(value: string): value is ContractVersion {
  return value === CONTRACT_VERSION;
}

export function isFlavour(value: string): value is Flavour {
  return FLAVOURS.some((flavour) => flavour === value);
}

export * from "./markers.js";
export * from "./schemas/index.js";

export const EXIT_TABLE = Object.freeze(
  exitTable.rows.map((row) =>
    Object.freeze({
      ...row,
      argv: Object.freeze([...row.argv]),
      penumbra_verdict: Object.freeze({ ...row.penumbra_verdict }),
    }),
  ),
);

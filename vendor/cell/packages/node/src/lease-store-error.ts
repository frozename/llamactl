export type LeaseStoreErrorCode = "schema-newer-than-build" | "schema-version-invalid";

export class LeaseStoreError extends Error {
  readonly code: LeaseStoreErrorCode;
  readonly found: number | undefined;
  readonly supported: number;

  constructor(
    code: LeaseStoreErrorCode,
    message: string,
    found: number | undefined,
    supported: number,
  ) {
    super(message);
    this.name = "LeaseStoreError";
    this.code = code;
    this.found = found;
    this.supported = supported;
  }
}

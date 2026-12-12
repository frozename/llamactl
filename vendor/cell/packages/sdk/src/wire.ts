import {
  type AcquireRequest,
  AcquireRequestSchema,
  type AcquireResponse,
  AcquireResponseSchema,
  type DataPlaneRequest,
  DataPlaneRequestSchema,
  type ExecRequest,
  ExecRequestSchema,
  type HelloResponse,
  HelloResponseSchema,
  type SandboxOffer,
  SandboxOfferSchema,
} from "@cell/contract";

import { decodeDiscoveryJson, decodeWireJson } from "./json.js";
import { assertContractMatch, ContractMismatchError } from "./version.js";

const offerVersionKeys = new Set(["contract"]);
const helloVersionKeys = new Set(["contract", "protocol"]);

function checkVersion(text: string, hello: boolean): void {
  const value = decodeDiscoveryJson(text, hello ? helloVersionKeys : offerVersionKeys);
  if (
    typeof value !== "object" ||
    value === null ||
    !("contract" in value) ||
    typeof value.contract !== "string"
  ) {
    throw new TypeError("Missing contract version");
  }
  if (!/^v[1-9][0-9]*$/.test(value.contract)) throw new TypeError("Malformed contract version");
  if (
    hello &&
    (!("protocol" in value) ||
      !Number.isSafeInteger(value.protocol) ||
      typeof value.protocol !== "number" ||
      value.protocol <= 0)
  ) {
    throw new TypeError("Malformed protocol version");
  }
  assertContractMatch(value.contract);
  if (hello && "protocol" in value && value.protocol !== 3 && typeof value.protocol === "number")
    throw new ContractMismatchError(value.protocol, 3);
}

export function buildAcquire(request: AcquireRequest): AcquireRequest {
  return AcquireRequestSchema.parse(request);
}
export function buildDataRequest(request: DataPlaneRequest): DataPlaneRequest {
  return DataPlaneRequestSchema.parse(request);
}
export function parseOffer(text: string): SandboxOffer {
  checkVersion(text, false);
  return SandboxOfferSchema.parse(decodeWireJson(text));
}
export function parseHello(text: string): HelloResponse {
  if (!text.endsWith("\n")) throw new TypeError("Invalid hello framing");
  const line = text.slice(0, -1);
  if (
    line !== line.trim() ||
    line.includes("\n") ||
    line.includes("\r") ||
    new TextEncoder().encode(line).length > 16777216
  )
    throw new TypeError("Invalid hello framing");
  checkVersion(line, true);
  return HelloResponseSchema.parse(decodeWireJson(line));
}
export function parseAcquire(text: string): AcquireResponse {
  return AcquireResponseSchema.parse(decodeWireJson(text));
}

export interface Transport {
  request(procedure: string, request: unknown): Promise<string>;
}
export async function acquire(
  transport: Transport,
  request: AcquireRequest,
): Promise<AcquireResponse> {
  return parseAcquire(await transport.request("sandbox.acquire", buildAcquire(request)));
}

export interface CliMapping {
  readonly kind: "check" | "build";
  readonly class: "check-m" | "build-m";
  readonly ttlS: number;
  readonly priority: 2 | 3;
  readonly preemptible: true;
  readonly waitMs: number;
  readonly timeoutS: number;
}
export function mapCliClass(
  checkClass: "test" | "typecheck" | "lint" | "build",
  requested?: number,
  limit?: number,
): CliMapping {
  if (requested !== undefined && (!Number.isSafeInteger(requested) || requested <= 0))
    throw new RangeError("Timeout must be a positive safe integer");
  const build = checkClass === "build";
  const timeout = requested ?? (checkClass === "test" ? 300 : 600);
  return {
    kind: build ? "build" : "check",
    class: build ? "build-m" : "check-m",
    ttlS: build ? 1800 : 900,
    priority: build ? 2 : 3,
    preemptible: true,
    waitMs: 5000,
    timeoutS: Math.min(timeout, limit ?? timeout),
  };
}

/** Map the specified CLI acquisition fields; caller supplies the remaining wire fields. */
export function buildCliAcquire(
  checkClass: "test" | "typecheck" | "lint" | "build",
  fields: Pick<AcquireRequest, "client" | "tag" | "requirements" | "flavour">,
): AcquireRequest {
  const { kind, class: classId, ttlS, priority, preemptible, waitMs } = mapCliClass(checkClass);
  return buildAcquire({ ...fields, kind, class: classId, ttlS, priority, preemptible, waitMs });
}

/** Map command, directory and effective timeout while requiring the unresolved fields from the caller. */
export function buildCliExec(
  checkClass: "test" | "typecheck" | "lint" | "build",
  request: ExecRequest,
  limit: number,
  timeout?: number,
): ExecRequest {
  return ExecRequestSchema.parse({
    ...request,
    args: { ...request.args, timeoutS: mapCliClass(checkClass, timeout, limit).timeoutS },
  });
}

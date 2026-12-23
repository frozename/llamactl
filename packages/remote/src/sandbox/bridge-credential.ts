import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

import type { SandboxClientProcedure } from "./service.js";

const issuer = "llamactl-local";

interface VerifyInput {
  issuer: string;
  keyId: string;
  algorithm: string;
  credential: string;
  claimsBytes: Uint8Array;
}

export interface BridgeCredential {
  controlKeys: readonly {
    issuer: string;
    keyId: string;
    algorithm: "EdDSA";
    nodes: readonly string[];
    clients: readonly string[];
  }[];
  verifier: { verify(input: VerifyInput): Promise<Uint8Array | undefined> };
  decodeCredential(bearer: string): { claimsBytes: Uint8Array; keyId: string } | undefined;
  clientBearer: (clientId: string, procedure: SandboxClientProcedure) => string;
  operatorBearer: () => string;
  isOperator(bearer: string): boolean;
  /**
   * Revoked clients whose leases the agent is still releasing. Their credentials keep
   * verifying so in-process callers can list and release those leases; a request from the
   * client itself fails earlier, at the sandbox bearer check.
   */
  releasing: Set<string>;
  /**
   * Clients this bridge minted a credential for since the reaper last took them, so the reaper
   * also finds a client that was configured and revoked between two of its passes.
   */
  minted: Set<string>;
}

function decodePart(encoded: string): Buffer | undefined {
  const bytes = Buffer.from(encoded, "base64url");
  return bytes.length > 0 && bytes.toString("base64url") === encoded ? bytes : undefined;
}

function splitCredential(bearer: string): { claimsBytes: Buffer; signature: Buffer } | undefined {
  const [payload, tag, extra] = bearer.split(".");
  if (payload === undefined || tag?.length !== 86 || extra !== undefined) return undefined;
  const claimsBytes = decodePart(payload);
  const signature = decodePart(tag);
  if (claimsBytes === undefined || signature === undefined) return undefined;
  return { claimsBytes, signature };
}

export function createBridgeCredential(
  nodeId: string,
  clientIds: () => readonly string[],
  epochSeconds: () => number,
): BridgeCredential {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = randomUUID();
  const operator = randomBytes(32).toString("base64url");
  const operatorBytes = Buffer.from(operator);
  const releasing = new Set<string>();
  const minted = new Set<string>();
  const controlKey = {
    issuer,
    keyId,
    algorithm: "EdDSA" as const,
    nodes: [nodeId],
    get clients(): readonly string[] {
      const live = clientIds();
      return releasing.size === 0 ? live : [...new Set([...live, ...releasing])];
    },
  };
  const verifier = {
    verify(input: VerifyInput): Promise<Uint8Array | undefined> {
      if (input.issuer !== issuer || input.keyId !== keyId || input.algorithm !== "EdDSA") {
        return Promise.resolve(undefined);
      }
      const decoded = splitCredential(input.credential);
      const valid =
        decoded !== undefined && verify(null, input.claimsBytes, publicKey, decoded.signature);
      return Promise.resolve(valid ? input.claimsBytes : undefined);
    },
  };
  return {
    controlKeys: [controlKey],
    verifier,
    decodeCredential(bearer: string): { claimsBytes: Uint8Array; keyId: string } | undefined {
      const decoded = splitCredential(bearer);
      return decoded === undefined ? undefined : { claimsBytes: decoded.claimsBytes, keyId };
    },
    clientBearer(clientId: string, procedure: SandboxClientProcedure): string {
      minted.add(clientId);
      const now = epochSeconds();
      const claims = {
        v: 1,
        iss: issuer,
        aud: "cell:sandbox-control",
        node: nodeId,
        client: clientId,
        verbs: [procedure],
        iat: now,
        // The router ends an open events stream sooner, once its credential is revoked or replaced.
        exp: now + (procedure === "sandbox.events" ? 900 : 60),
      };
      const bytes = Buffer.from(JSON.stringify(claims));
      return `${bytes.toString("base64url")}.${sign(null, bytes, privateKey).toString("base64url")}`;
    },
    operatorBearer: (): string => operator,
    isOperator(bearer: string): boolean {
      const bytes = Buffer.from(bearer);
      return bytes.length === operatorBytes.length && timingSafeEqual(bytes, operatorBytes);
    },
    releasing,
    minted,
  };
}

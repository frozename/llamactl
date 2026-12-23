import { CONTRACT_VERSION, type ContractVersion, isContractVersion } from "@cell/contract";

export class ContractMismatchError extends Error {
  override readonly name = "ContractMismatchError";
  readonly expected: ContractVersion | number;
  readonly received: string | number;

  constructor(received: string | number, expected: ContractVersion | number = CONTRACT_VERSION) {
    super(
      `sandbox contract mismatch: client speaks ${String(expected)}, node reports ${String(received)}`,
    );
    this.expected = expected;
    this.received = received;
  }
}

/** Fails closed when a node reports a contract this client does not speak. */
export function assertContractMatch(reported: string): ContractVersion {
  if (!isContractVersion(reported)) {
    throw new ContractMismatchError(reported);
  }
  return reported;
}

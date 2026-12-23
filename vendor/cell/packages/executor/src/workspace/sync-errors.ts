export class SyncReject extends Error {
  readonly code = "reject";

  constructor() {
    super("Invalid workspace synchronization");
  }
}

export class SyncQuota extends Error {
  readonly code = "quota";
}

export class SyncUnavailable extends Error {
  readonly code = "unavailable";
}

export class SyncPreempted extends Error {
  readonly code = "preempted";
}

export class SyncLeaseInvalid extends Error {
  readonly code = "lease_invalid";
}

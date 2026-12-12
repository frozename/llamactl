interface PendingTeardown {
  tail?: Promise<void>;
  removal?: Promise<void>;
}

/** A queued unit removal is stronger evidence than a competing invocation scan. */
export class LeaseTeardown {
  private readonly pending = new Map<string, PendingTeardown>();

  busy(leaseId: string): boolean {
    return this.pending.has(leaseId);
  }

  stop(leaseId: string, operation: () => Promise<void>): Promise<void> {
    const queue = this.queueFor(leaseId);
    if (queue.removal !== undefined) return queue.removal;
    const stopped = this.enqueue(leaseId, queue, async () => {
      if (queue.removal === undefined) await operation();
    });
    // Wait for removal outside the queue so it can run after the scan settles.
    return stopped.then(
      () => queue.removal,
      (error: unknown) => {
        if (queue.removal !== undefined) return queue.removal;
        throw error;
      },
    );
  }

  remove(leaseId: string, operation: () => Promise<void>): Promise<void> {
    const queue = this.queueFor(leaseId);
    queue.removal ??= this.enqueue(leaseId, queue, operation);
    return queue.removal;
  }

  private queueFor(leaseId: string): PendingTeardown {
    const existing = this.pending.get(leaseId);
    if (existing !== undefined) return existing;
    const queue: PendingTeardown = {};
    this.pending.set(leaseId, queue);
    return queue;
  }

  private enqueue(
    leaseId: string,
    queue: PendingTeardown,
    operation: () => Promise<void>,
  ): Promise<void> {
    const result = queue.tail === undefined ? operation() : queue.tail.then(operation);
    const clear = (): void => {
      if (queue.tail === tail) this.pending.delete(leaseId);
    };
    const tail = result.then(clear, clear);
    queue.tail = tail;
    return result;
  }
}

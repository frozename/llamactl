type Terminated = "preempted" | "lease_invalid";
type Live = {
  controller: AbortController;
  exclusive: boolean;
  done: { promise: Promise<void>; resolve(value: undefined): void };
};

export class Activities {
  private readonly live = new Map<string, Set<Live>>();
  private readonly exclusive = new Map<string, number>();

  hasExclusive(id: string): boolean {
    return (this.exclusive.get(id) ?? 0) > 0;
  }

  begin(id: string, exclusive: boolean): { signal: AbortSignal; finish(): void } {
    const group = this.live.get(id) ?? new Set<Live>();
    const activity = {
      controller: new AbortController(),
      exclusive,
      done: Promise.withResolvers<undefined>(),
    };
    group.add(activity);
    this.live.set(id, group);
    if (exclusive) this.exclusive.set(id, (this.exclusive.get(id) ?? 0) + 1);
    return {
      signal: activity.controller.signal,
      finish: (): void => {
        if (!group.delete(activity)) return;
        if (group.size === 0) this.live.delete(id);
        if (activity.exclusive) {
          const count = (this.exclusive.get(id) ?? 1) - 1;
          if (count === 0) this.exclusive.delete(id);
          else this.exclusive.set(id, count);
        }
        activity.done.resolve(undefined);
      },
    };
  }

  abort(id: string, reason: Terminated): void {
    for (const { controller } of this.live.get(id) ?? []) controller.abort(reason);
  }

  async close(): Promise<void> {
    const work = [...this.live.values()].flatMap((set) => [...set]);
    for (const { controller } of work) controller.abort("lease_invalid");
    await Promise.all(work.map(({ done }) => done.promise));
  }
}

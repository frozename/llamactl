import type { RequestPriority } from "./queue-policy.js";

export interface ParkedReplayRequest {
  id: string;
  ownerNodeId: string;
  gatewayId?: string;
  principal: string;
  ordering?: { kind: "independent" } | { kind: "sequence"; key: string } | undefined;
  pinned?: boolean;
  profile: string;
  priority: RequestPriority;
  arrivedAtMs: number;
  parkedAtMs: number;
  retryAtMs: number;
  parkDeadlineMs?: number;
  cancelAtMs?: number;
  firstResponseDeadlineMs: number;
  completionDeadlineMs?: number;
  estimatedSwitchMs?: number;
  estimatedFirstTokenMs?: number;
  estimatedExecutionMs?: number;
  actualSwitchMs: number;
  actualFirstTokenMs: number;
  actualExecutionMs: number;
  switchFails?: boolean;
}

export interface ParkedQueueReplay {
  owners: readonly {
    ownerNodeId: string;
    availableAtMs: number;
    residency?: { profile: string; verifiedUntilMs: number };
  }[];
  requests: readonly ParkedReplayRequest[];
  limits: {
    maxSwitchWaitMs: number;
    maxOvertakes: number;
    starvationBoundMs: number;
    maxQueuedPerOwner: number;
    maxInFlightPerPrincipal: number;
    maxQueuedPerProfile: number;
    maxQueuedWorkMsPerProfile: number;
  };
}

interface Dispatch {
  id: string;
  ownerNodeId: string;
  gatewayId?: string;
  startedAtMs: number;
  queueWaitMs: number;
  switchAtMs?: number;
  switchDelayMs?: number;
  switchCutoffMs?: number;
  firstTokenAtMs?: number;
  firstTokenLatencyMs?: number;
  completionLatencyMs?: number;
}

interface Outcome {
  id: string;
  ownerNodeId: string;
  gatewayId?: string;
  outcome: "completed" | "timeout" | "overload" | "cancelled" | "switch-failed";
  atMs: number;
  terminalErrorLatencyMs?: number;
}

interface ReplayRun {
  accepted: number;
  switches: number;
  dispatches: Dispatch[];
  outcomes: Outcome[];
  firstResponseMisses: number;
  completionMisses: number;
  switchCutoffMisses: number;
  missingOrdering: number;
  missingResidency: number;
  missingServiceEstimate: number;
}

type Owner = ParkedQueueReplay["owners"][number];
type Limits = ParkedQueueReplay["limits"];

interface Waiting {
  request: ParkedReplayRequest;
  order: number;
  overtakes: number;
}

interface SwitchReservation {
  entry: Waiting;
  cutoffMs: number;
}

interface Choice {
  entry: Waiting;
  reservations?: readonly SwitchReservation[];
}

interface ActiveWork {
  entry: Waiting;
  outcome: "completed" | "switch-failed";
  selectedProfile?: string;
}

const infinity = Number.POSITIVE_INFINITY;

function canReorder(request: ParkedReplayRequest): boolean {
  return request.pinned !== true && request.ordering !== undefined;
}

function queueDeadline(request: ParkedReplayRequest): number {
  return Math.min(
    request.parkDeadlineMs ?? infinity,
    request.firstResponseDeadlineMs,
    request.completionDeadlineMs ?? infinity,
  );
}

function entryAt(request: ParkedReplayRequest): number {
  return Math.min(request.parkedAtMs, request.cancelAtMs ?? infinity, queueDeadline(request));
}

function sameSequence(a: ParkedReplayRequest, b: ParkedReplayRequest): boolean {
  return (
    a.principal === b.principal &&
    a.ordering?.kind === "sequence" &&
    b.ordering?.kind === "sequence" &&
    a.ordering.key === b.ordering.key
  );
}

function hasServiceEstimate(request: ParkedReplayRequest): boolean {
  return (
    request.estimatedSwitchMs !== undefined &&
    request.estimatedFirstTokenMs !== undefined &&
    request.estimatedExecutionMs !== undefined
  );
}

function eligibleAt(entry: Waiting): number {
  return entry.request.retryAtMs;
}

class OwnerReplay {
  private readonly waiting: Waiting[] = [];
  private readonly unfinished: Waiting[];
  private readonly incoming: Waiting[];
  private readonly result: ReplayRun;
  private availableAtMs: number;
  private residency: Owner["residency"];
  private active: ActiveWork | undefined;
  private now = 0;

  constructor(
    owner: Owner,
    requests: ParkedReplayRequest[],
    private readonly limits: Limits,
    private readonly proposed: boolean,
    result: ReplayRun,
  ) {
    this.availableAtMs = owner.availableAtMs;
    this.residency = owner.residency;
    this.unfinished = requests.map((request, order) => ({ request, order, overtakes: 0 }));
    this.incoming = [...this.unfinished].sort(
      (a, b) => entryAt(a.request) - entryAt(b.request) || a.order - b.order,
    );
    this.result = result;
  }

  run(): void {
    this.now = this.nextEventAt();
    while (Number.isFinite(this.now)) {
      this.settle();
      this.expire();
      let next = this.incoming[0];
      while (next !== undefined && entryAt(next.request) === this.now) {
        this.incoming.shift();
        this.enqueue(next);
        next = this.incoming[0];
      }
      if (this.availableAtMs <= this.now) this.dispatch();
      this.now = this.nextEventAt();
    }
  }

  private settle(): void {
    const active = this.active;
    if (active === undefined || this.availableAtMs > this.now) return;
    if (active.selectedProfile !== undefined) {
      this.residency = { profile: active.selectedProfile, verifiedUntilMs: infinity };
    }
    this.finish(active.entry, active.outcome, this.availableAtMs);
    this.active = undefined;
  }

  private nextEventAt(): number {
    let next = this.incoming[0] === undefined ? infinity : entryAt(this.incoming[0].request);
    if (this.active !== undefined) next = Math.min(next, this.availableAtMs);
    if (this.waiting.length > 0) {
      const candidates = [this.availableAtMs, this.residency?.verifiedUntilMs ?? infinity];
      for (const { request } of this.waiting) {
        candidates.push(
          queueDeadline(request),
          request.cancelAtMs ?? infinity,
          request.retryAtMs,
          request.parkedAtMs + this.limits.starvationBoundMs,
        );
      }
      for (const at of candidates) if (at > this.now) next = Math.min(next, at);
    }
    return next;
  }

  private expire(): void {
    for (const entry of [...this.waiting]) {
      const failure = this.timedOut(entry.request);
      if (failure !== undefined) this.finish(entry, failure, this.now);
    }
  }

  private timedOut(request: ParkedReplayRequest): "cancelled" | "timeout" | undefined {
    if ((request.cancelAtMs ?? infinity) <= this.now) return "cancelled";
    if (queueDeadline(request) <= this.now) return "timeout";
  }

  private enqueue(entry: Waiting): void {
    const { request } = entry;
    if (request.ordering === undefined) this.result.missingOrdering++;
    if (this.residentProfile() === undefined) this.result.missingResidency++;
    if (!hasServiceEstimate(request)) this.result.missingServiceEstimate++;
    const failure = this.timedOut(request);
    if (failure !== undefined) {
      this.finish(entry, failure, this.now);
      return;
    }
    if (this.proposed && canReorder(request) && !this.feasible(request)) {
      this.finish(entry, "timeout", this.now);
      return;
    }
    const principalCount =
      this.waiting.filter(({ request: queued }) => queued.principal === request.principal).length +
      (this.active?.entry.request.principal === request.principal ? 1 : 0);
    if (
      this.waiting.length >= this.limits.maxQueuedPerOwner ||
      principalCount >= this.limits.maxInFlightPerPrincipal ||
      (this.proposed && canReorder(request) && !this.admitProfile(entry))
    ) {
      this.finish(entry, "overload", this.now);
      return;
    }
    this.waiting.push(entry);
  }

  private admitProfile(entry: Waiting): boolean {
    const { request } = entry;
    const matching = this.waiting.filter(
      ({ request: queued }) => queued.profile === request.profile,
    );
    const workMs = [entry, ...matching].reduce(
      (total, next) =>
        total + (next.request.estimatedExecutionMs ?? this.limits.maxQueuedWorkMsPerProfile),
      0,
    );
    if (
      matching.length >= this.limits.maxQueuedPerProfile ||
      workMs > this.limits.maxQueuedWorkMsPerProfile
    )
      return false;

    if (request.profile !== this.residentProfile()) return true;
    const comparable = this.reorderingWindow(this.heads());
    const reservations = this.reservations(comparable);
    if (!this.compatible(comparable[0]?.request, request)) return true;
    return this.canBackfill(request, reservations, Math.max(this.now, this.availableAtMs) + workMs);
  }

  private feasible(request: ParkedReplayRequest): boolean {
    const start = Math.max(this.now, this.availableAtMs, request.retryAtMs);
    const switchMs = this.residentProfile() === request.profile ? 0 : request.estimatedSwitchMs;
    if (switchMs === undefined) return true;
    return (
      start + switchMs + (request.estimatedFirstTokenMs ?? 0) <= request.firstResponseDeadlineMs &&
      start + switchMs + (request.estimatedExecutionMs ?? 0) <=
        (request.completionDeadlineMs ?? infinity)
    );
  }

  private residentProfile(): string | undefined {
    return this.residency !== undefined && this.residency.verifiedUntilMs > this.now
      ? this.residency.profile
      : undefined;
  }

  private rank(request: ParkedReplayRequest): number {
    return request.priority === "interactive" ||
      request.parkedAtMs + this.limits.starvationBoundMs <= this.now
      ? 0
      : 1;
  }

  private heads(): Waiting[] {
    return this.waiting
      .filter(
        (entry) =>
          !this.unfinished.some(
            (older) => older.order < entry.order && sameSequence(older.request, entry.request),
          ),
      )
      .sort((a, b) => this.rank(a.request) - this.rank(b.request) || a.order - b.order);
  }

  private compatible(
    first: ParkedReplayRequest | undefined,
    request: ParkedReplayRequest,
  ): boolean {
    return first?.priority === request.priority && this.rank(first) === this.rank(request);
  }

  private reorderingWindow(heads: Waiting[]): Waiting[] {
    const window: Waiting[] = [];
    for (const entry of heads) {
      if (!canReorder(entry.request) || !this.compatible(heads[0]?.request, entry.request)) break;
      window.push(entry);
    }
    return window;
  }

  private reservations(window: Waiting[]): SwitchReservation[] {
    const resident = this.residentProfile();
    if (resident === undefined) return [];
    const reservations = new Map<string, SwitchReservation>();
    for (const entry of window) {
      const { request } = entry;
      if (request.profile === resident || reservations.has(request.profile)) continue;
      const deadlineCutoff =
        request.firstResponseDeadlineMs -
        (request.estimatedSwitchMs ?? 0) -
        (request.estimatedFirstTokenMs ?? 0);
      reservations.set(request.profile, {
        entry,
        cutoffMs: Math.min(request.parkedAtMs + this.limits.maxSwitchWaitMs, deadlineCutoff),
      });
    }
    return [...reservations.values()].sort(
      (a, b) => a.cutoffMs - b.cutoffMs || a.entry.order - b.entry.order,
    );
  }

  private canBackfill(
    request: ParkedReplayRequest,
    reservations: readonly SwitchReservation[],
    drainAtMs: number,
  ): boolean {
    return reservations.every(
      ({ entry, cutoffMs }) =>
        hasServiceEstimate(request) &&
        hasServiceEstimate(entry.request) &&
        entry.overtakes < this.limits.maxOvertakes &&
        drainAtMs <= cutoffMs,
    );
  }

  private choose(): Choice | undefined {
    const heads = this.heads();
    const baseline = heads.find((entry) => eligibleAt(entry) <= this.now);
    if (baseline === undefined) return undefined;
    const window = this.reorderingWindow(heads);
    if (!window.includes(baseline)) return { entry: baseline };
    const resident = this.residentProfile();
    const reservations = this.reservations(window);
    if (!this.proposed) return { entry: baseline, reservations };
    const protectedSwitch = reservations[0];
    if (resident === undefined || protectedSwitch === undefined) return { entry: baseline };
    const warm = window.find(
      (entry) => entry.request.profile === resident && eligibleAt(entry) <= this.now,
    );
    if (
      warm !== undefined &&
      this.canBackfill(
        warm.request,
        reservations,
        this.now + (warm.request.estimatedExecutionMs ?? infinity),
      )
    )
      return { entry: warm, reservations };
    const next = this.nextProtectedSwitch(baseline, protectedSwitch, resident);
    return eligibleAt(next) > this.now ? undefined : { entry: next, reservations };
  }

  private nextProtectedSwitch(
    baseline: Waiting,
    preferred: SwitchReservation,
    resident: string,
  ): Waiting {
    const { request } = baseline;
    if (request.profile === resident) return preferred.entry;
    const { estimatedSwitchMs, estimatedExecutionMs } = request;
    if (
      request.profile !== preferred.entry.request.profile &&
      estimatedSwitchMs !== undefined &&
      estimatedExecutionMs !== undefined &&
      hasServiceEstimate(preferred.entry.request) &&
      this.now + estimatedSwitchMs + estimatedExecutionMs > preferred.cutoffMs &&
      this.feasible(preferred.entry.request)
    ) {
      return preferred.entry;
    }
    return baseline;
  }

  private dispatch(): void {
    let selection = this.choose();
    while (selection !== undefined) {
      const { entry, reservations } = selection;
      const { request } = entry;
      if (!this.proposed || !canReorder(request) || this.feasible(request)) {
        this.start(entry, reservations);
        return;
      }
      this.finish(entry, "timeout", this.now);
      selection = this.choose();
    }
  }

  private start(entry: Waiting, reservations: readonly SwitchReservation[] = []): void {
    const { request } = entry;
    const switching = this.residentProfile() !== request.profile;
    const loadMs = switching ? request.actualSwitchMs : 0;
    const dispatch: Dispatch = {
      id: request.id,
      ownerNodeId: request.ownerNodeId,
      ...(request.gatewayId === undefined ? {} : { gatewayId: request.gatewayId }),
      startedAtMs: this.now,
      queueWaitMs: this.now - request.parkedAtMs,
    };
    if (switching) this.recordSwitch(dispatch, entry, reservations);
    else if (this.proposed) {
      for (const { entry: waiting } of reservations) waiting.overtakes++;
    }
    this.result.dispatches.push(dispatch);
    this.waiting.splice(this.waiting.indexOf(entry), 1);
    if (switching) this.residency = undefined;
    if (switching && request.switchFails === true) {
      this.availableAtMs = this.now + loadMs;
      this.active = { entry, outcome: "switch-failed" };
      return;
    }
    this.result.accepted++;
    this.availableAtMs = this.now + loadMs + request.actualExecutionMs;
    this.recordResponse(dispatch, request, loadMs);
    // The slot remains occupied even when a deadline passes after dispatch.
    this.active = {
      entry,
      outcome: "completed",
      ...(switching ? { selectedProfile: request.profile } : {}),
    };
  }

  private recordSwitch(
    dispatch: Dispatch,
    entry: Waiting,
    reservations: readonly SwitchReservation[],
  ): void {
    this.result.switches++;
    dispatch.switchAtMs = this.now;
    dispatch.switchDelayMs = this.now - entry.request.parkedAtMs;
    const reservation = reservations.find((candidate) => candidate.entry === entry);
    if (reservation === undefined) return;
    dispatch.switchCutoffMs = reservation.cutoffMs;
    if (this.now > reservation.cutoffMs) this.result.switchCutoffMisses++;
  }

  private recordResponse(dispatch: Dispatch, request: ParkedReplayRequest, loadMs: number): void {
    dispatch.firstTokenAtMs = this.now + loadMs + request.actualFirstTokenMs;
    dispatch.firstTokenLatencyMs = dispatch.firstTokenAtMs - request.arrivedAtMs;
    if (dispatch.firstTokenAtMs > request.firstResponseDeadlineMs)
      this.result.firstResponseMisses++;
    if (request.completionDeadlineMs !== undefined) {
      dispatch.completionLatencyMs = this.availableAtMs - request.arrivedAtMs;
      if (this.availableAtMs > request.completionDeadlineMs) this.result.completionMisses++;
    }
  }

  private finish(entry: Waiting, outcome: Outcome["outcome"], atMs: number): void {
    const { request } = entry;
    const waiting = this.waiting.indexOf(entry);
    if (waiting >= 0) this.waiting.splice(waiting, 1);
    this.unfinished.splice(this.unfinished.indexOf(entry), 1);
    if (
      outcome !== "completed" &&
      outcome !== "cancelled" &&
      atMs > request.firstResponseDeadlineMs
    ) {
      this.result.firstResponseMisses++;
    }
    this.result.outcomes.push({
      id: request.id,
      ownerNodeId: request.ownerNodeId,
      ...(request.gatewayId === undefined ? {} : { gatewayId: request.gatewayId }),
      outcome,
      atMs,
      ...(outcome === "completed" ? {} : { terminalErrorLatencyMs: atMs - request.arrivedAtMs }),
    });
  }
}

function validateOwnersAndLimits(input: ParkedQueueReplay): Set<string> {
  const owners = new Set<string>();
  for (const owner of input.owners) {
    if (owners.has(owner.ownerNodeId)) throw new Error("duplicate replay owner");
    const verifiedUntilMs = owner.residency?.verifiedUntilMs;
    if (
      !validTime(owner.availableAtMs) ||
      (verifiedUntilMs !== undefined && !validTime(verifiedUntilMs))
    ) {
      throw new Error("invalid replay owner timing");
    }
    owners.add(owner.ownerNodeId);
  }
  if (!Number.isSafeInteger(input.limits.maxOvertakes) || input.limits.maxOvertakes > 2) {
    throw new Error("invalid replay overtake count");
  }
  for (const limit of Object.values(input.limits)) {
    if (!validTime(limit)) throw new Error("invalid replay limit");
  }
  return owners;
}

function registerSequence(request: ParkedReplayRequest, sequences: Map<string, string>): void {
  if (request.ordering?.kind !== "sequence") return;
  const sequence = JSON.stringify([request.principal, request.ordering.key]);
  const owner = sequences.get(sequence);
  if (owner !== undefined && owner !== request.ownerNodeId) {
    throw new Error("replay sequence spans owners");
  }
  sequences.set(sequence, request.ownerNodeId);
}

function groupRequests(input: ParkedQueueReplay): Map<string, ParkedReplayRequest[]> {
  const owners = validateOwnersAndLimits(input);
  const sequences = new Map<string, string>();
  const seen = new Set<string>();
  const grouped = new Map<string, ParkedReplayRequest[]>();
  for (const request of input.requests) {
    if (!owners.has(request.ownerNodeId)) throw new Error("unknown replay owner");
    const identity = JSON.stringify([request.ownerNodeId, request.principal, request.id]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    registerSequence(request, sequences);
    validateTiming(request);
    const queued = grouped.get(request.ownerNodeId) ?? [];
    queued.push(request);
    grouped.set(request.ownerNodeId, queued);
  }
  for (const queued of grouped.values()) queued.sort((a, b) => a.arrivedAtMs - b.arrivedAtMs);
  return grouped;
}

function validTime(time: number): boolean {
  return Number.isFinite(time) && time >= 0;
}

function validateTiming(request: ParkedReplayRequest): void {
  const times = [
    request.arrivedAtMs,
    request.parkedAtMs,
    request.retryAtMs,
    request.parkDeadlineMs,
    request.cancelAtMs,
    request.firstResponseDeadlineMs,
    request.completionDeadlineMs,
    request.estimatedSwitchMs,
    request.estimatedFirstTokenMs,
    request.estimatedExecutionMs,
    request.actualSwitchMs,
    request.actualFirstTokenMs,
    request.actualExecutionMs,
  ];
  if (
    times.some((time) => time !== undefined && !validTime(time)) ||
    request.arrivedAtMs > entryAt(request) ||
    request.parkedAtMs > request.retryAtMs ||
    request.actualFirstTokenMs > request.actualExecutionMs ||
    request.actualExecutionMs === 0 ||
    (request.switchFails === true && request.actualSwitchMs === 0)
  ) {
    throw new Error("invalid replay request timing");
  }
}

function run(
  input: ParkedQueueReplay,
  grouped: ReadonlyMap<string, ParkedReplayRequest[]>,
  proposed: boolean,
): ReplayRun {
  const result: ReplayRun = {
    accepted: 0,
    switches: 0,
    dispatches: [],
    outcomes: [],
    firstResponseMisses: 0,
    completionMisses: 0,
    switchCutoffMisses: 0,
    missingOrdering: 0,
    missingResidency: 0,
    missingServiceEstimate: 0,
  };
  for (const owner of input.owners) {
    const requests = grouped.get(owner.ownerNodeId);
    if (requests === undefined) continue;
    new OwnerReplay(owner, requests, input.limits, proposed, result).run();
  }
  result.dispatches.sort((a, b) => a.startedAtMs - b.startedAtMs);
  result.outcomes.sort((a, b) => a.atMs - b.atMs);
  return result;
}

/** Counterfactual single-slot replay. It has no access to live owner admission or HTTP ordering. */
export function compareParkedQueueReplay(input: ParkedQueueReplay): {
  baseline: ReplayRun;
  proposed: ReplayRun;
} {
  const grouped = groupRequests(input);
  return { baseline: run(input, grouped, false), proposed: run(input, grouped, true) };
}

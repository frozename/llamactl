import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { ControlPlaneDependencies } from "../control-plane/types.js";
import type { DataPlaneDependencies } from "../data-plane/types.js";
import type { NodeService, NodeServiceDependencies } from "./types.js";

import { createControlPlaneWithStore } from "../control-plane/compose.js";
import { handleDataPlane } from "../data-plane/index.js";
import { createDependencyCollection } from "../dependency-collection.js";
import { LeaseStore } from "../lease-store.js";
import { Activities } from "./activities.js";
import { createHandlers } from "./handlers.js";
import { createLeaseStoreAdapter } from "./lease-store-adapter.js";
import { canProvision, resolveLeaseBackend, RuntimeRegistry } from "./runtime-registry.js";

function serviceAdmission(deps: NodeServiceDependencies): ControlPlaneDependencies["admission"] {
  return {
    ...deps.admission,
    catalogue(): AdmissionCatalogue {
      const catalogue = deps.admission.catalogue();
      const classes = catalogue.classes.flatMap<AdmissionCatalogue["classes"][number]>((item) => {
        if (!canProvision(item.kind)) return [];
        const [first, ...rest] = item.flavours.filter((flavour) => {
          const backend = deps.resolveBackend(flavour, item.id);
          return backend?.createWorkspace !== undefined && backend.createLease !== undefined;
        });
        return first === undefined ? [] : [{ ...item, flavours: [first, ...rest] }];
      });
      return {
        ...catalogue,
        classes,
        flavours: catalogue.flavours.filter(({ flavour }) =>
          classes.some((item) => item.flavours.includes(flavour)),
        ),
      };
    },
  };
}

function dataPlaneFlowLimits(
  deps: NodeServiceDependencies,
): Pick<
  DataPlaneDependencies,
  | "bodyBudgetBytes"
  | "bodyBudgetPerClientBytes"
  | "bodyMinBytesPerSecond"
  | "bodyRateGraceMs"
  | "readDeadlineMs"
> {
  return {
    ...(deps.bodyBudgetBytes === undefined ? {} : { bodyBudgetBytes: deps.bodyBudgetBytes }),
    ...(deps.bodyBudgetPerClientBytes === undefined
      ? {}
      : { bodyBudgetPerClientBytes: deps.bodyBudgetPerClientBytes }),
    ...(deps.bodyMinBytesPerSecond === undefined
      ? {}
      : { bodyMinBytesPerSecond: deps.bodyMinBytesPerSecond }),
    ...(deps.bodyRateGraceMs === undefined ? {} : { bodyRateGraceMs: deps.bodyRateGraceMs }),
    ...(deps.readDeadlineMs === undefined ? {} : { readDeadlineMs: deps.readDeadlineMs }),
  };
}

/** Owns restart, workspace recovery and shutdown for one node database. */
export async function createNodeService(deps: NodeServiceDependencies): Promise<NodeService> {
  const closing = new AbortController();
  const activities = new Activities();
  const admission = serviceAdmission(deps);
  const now = deps.epochSeconds ?? ((): number => Math.floor(Date.now() / 1000));
  const observed: { live?: ReadonlySet<string> } = {};
  const list = deps.liveLeaseIds?.bind(deps);
  const store = new LeaseStore(
    deps.databasePath,
    now,
    list === undefined
      ? undefined
      : (): ReadonlySet<string> => {
          observed.live = list();
          return observed.live;
        },
  );
  try {
    const collection = createDependencyCollection(
      store.dependencyCache.retention,
      deps.dependencyRetention,
      now,
      closing.signal,
    );
    // A previous process's absent registry entry is not proof an isolation unit is gone.
    // Without a backend lister, production crash orphans keep their slots reserved.
    const unconfirmed = new Set(
      store.unconfirmedUnitIds().filter((id) => observed.live?.has(id) ?? true),
    );
    const registry = new RuntimeRegistry(deps, store, unconfirmed, (id, reason) => {
      activities.abort(id, reason);
    });
    const controlDeps = { ...deps, admission, units: registry.units };
    const { plane, transitions } = createControlPlaneWithStore(controlDeps, store);
    const data: DataPlaneDependencies = {
      node: deps.node,
      execTokenKey: new Uint8Array(deps.execTokenKey),
      now,
      hasMaintenanceGrant: deps.hasMaintenanceGrant.bind(deps),
      handlers: createHandlers(deps, store, registry, (event) => {
        transitions([event]);
      }),
      leaseStore: createLeaseStoreAdapter(
        deps,
        store,
        registry,
        activities,
        transitions,
        closing.signal,
      ),
      ...dataPlaneFlowLimits(deps),
    };
    await store.recoverWorkspaces((lease) => resolveLeaseBackend(deps, lease));
    let closed: Promise<void> | undefined;
    async function close(): Promise<void> {
      closing.abort();
      try {
        await plane.close();
        const [stopped] = await Promise.all([registry.close(), activities.close()]);
        store.recordStoppedUnits(stopped);
      } finally {
        await collection?.settled();
        store.close();
      }
    }
    return {
      control: plane,
      handle: (input) => handleDataPlane({ ...input, deps: data }),
      ...(collection === undefined ? {} : { collectDependencies: collection.collect }),
      close: () => (closed ??= close()),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

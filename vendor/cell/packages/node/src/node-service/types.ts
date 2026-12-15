import type { DataPlaneVerb, Flavour, Toolchains } from "@cell/contract";
import type { IsolationBackend, IsolationLeaseOptions, PrepareNetwork } from "@cell/executor";

import type {
  ControlPlane,
  ControlPlaneDependencies,
  ControlUnitLease,
} from "../control-plane/types.js";
import type { DataPlaneDependencies, HandleDataPlaneInput } from "../data-plane/types.js";
import type {
  DependencyCollectionResult,
  DependencyRetentionOwner,
} from "../dependency-collection.js";
import type { WorkspaceRetentionPolicy } from "../workspace-gc.js";

export type NodeServiceDataPlaneConfig = {
  /** Absolute sandbox path and toolchains verified inside the selected backend. */
  readonly root: string;
  readonly toolchains: Toolchains;
  readonly implementedVerbs: readonly DataPlaneVerb[];
  readonly prepareNetwork?: PrepareNetwork;
  readonly transferMaxBytes?: number;
};

export type NodeServiceDependencies = Omit<ControlPlaneDependencies, "units"> & {
  /** Production embedders must list live units at startup or crash-orphaned slots stay reserved. */
  liveLeaseIds?: () => ReadonlySet<string>;
  /** Resolve the original storage owner, including for recovery and GC of older grants. */
  resolveBackend(flavour: Flavour, classId: string): IsolationBackend | undefined;
  describeDataPlane(flavour: Flavour, classId: string): NodeServiceDataPlaneConfig;
  hasMaintenanceGrant(clientId: string): boolean;
  readonly allowedEnv: ReadonlySet<string>;
  readonly workspaceRetention: WorkspaceRetentionPolicy;
  /** Opt in only for an isolated dependency storage owner using this database. */
  readonly dependencyRetention?: DependencyRetentionOwner;
  runtimeOptions?(
    lease: ControlUnitLease,
  ): Pick<IsolationLeaseOptions, "image" | "workspaceStorageRemaining">;
} & Pick<
    DataPlaneDependencies,
    | "bodyBudgetBytes"
    | "bodyBudgetPerClientBytes"
    | "bodyMinBytesPerSecond"
    | "bodyRateGraceMs"
    | "readDeadlineMs"
  >;

export type NodeService = {
  readonly control: ControlPlane;
  /** Until runtime rehydration lands, a restored workspace alone cannot serve probe or workspace operations. */
  handle(input: Omit<HandleDataPlaneInput, "deps">): Promise<number>;
  readonly collectDependencies?: (minimumAgeS: number) => Promise<DependencyCollectionResult>;
  close(): Promise<void>;
};

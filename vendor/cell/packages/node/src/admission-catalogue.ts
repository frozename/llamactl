import {
  type AcquireRequest,
  type Flavour,
  FLAVOUR_OS,
  isFlavour,
  isKindPreemptibility,
  isOfferedKind,
  type NodeSandboxRefusal,
  type SandboxClass,
  SandboxClassSchema,
  type Toolchains,
  ToolchainsSchema,
} from "@cell/contract";

export type AdmissionPriority = AcquireRequest["priority"];

export type AdmissionCatalogue = {
  enabled: boolean;
  draining: boolean;
  classes: SandboxClass[];
  flavours: ({ flavour: Flavour } & Toolchains)[];
};

export type AdmissionGrant = {
  selectedClass: SandboxClass;
  flavour: Flavour;
  ttlS: number;
  effectivePriority: AdmissionPriority;
  preemptible: boolean;
};

type Selection = Pick<AdmissionGrant, "selectedClass" | "flavour">;
type Eligibility = { reason: NodeSandboxRefusal } | Selection;

export function validateCatalogue(catalogue: AdmissionCatalogue): void {
  if (new Set(catalogue.classes.map(({ id }) => id)).size !== catalogue.classes.length) {
    throw new TypeError("Duplicate admission catalogue class ID");
  }
  if (
    new Set(catalogue.flavours.map(({ flavour }) => flavour)).size !== catalogue.flavours.length
  ) {
    throw new TypeError("Duplicate admission catalogue flavour");
  }
  if (catalogue.classes.some(({ flavours }) => new Set(flavours).size !== flavours.length)) {
    throw new TypeError("Duplicate admission class flavour");
  }
}

function matchingFlavours(
  request: AcquireRequest,
  catalogue: AdmissionCatalogue,
  selectedClass: SandboxClass,
): AdmissionCatalogue["flavours"] {
  return catalogue.flavours.filter(
    ({ flavour }) =>
      isFlavour(flavour) &&
      selectedClass.flavours.includes(flavour) &&
      (request.flavour === undefined || request.flavour === flavour) &&
      (request.requirements.os === undefined || request.requirements.os === FLAVOUR_OS[flavour]),
  );
}

export function eligibility(request: AcquireRequest, catalogue: AdmissionCatalogue): Eligibility {
  if (typeof catalogue.enabled !== "boolean" || typeof catalogue.draining !== "boolean") {
    throw new TypeError("Invalid admission catalogue state");
  }
  if (!catalogue.enabled) return { reason: "SandboxDisabled" };
  if (catalogue.draining) return { reason: "Draining" };
  if (
    !isOfferedKind(request.kind) ||
    !catalogue.classes.some(({ kind }) => kind === request.kind)
  ) {
    return { reason: "KindNotOffered" };
  }
  const candidate = catalogue.classes.find(
    ({ id, kind }) => id === request.class && kind === request.kind,
  );
  if (candidate === undefined) return { reason: "ClassUnknown" };
  if (candidate.network.runtime !== "none") return { reason: "KindNotOffered" };
  const selectedClass = SandboxClassSchema.parse(candidate);
  const flavours = matchingFlavours(request, catalogue, selectedClass);
  if (flavours.length === 0) return { reason: "FlavourUnavailable" };
  const item = flavours.find(({ bun }) => {
    const tools = ToolchainsSchema.parse({ bun });
    return request.requirements.bun === undefined || tools.bun.includes(request.requirements.bun);
  });
  return item === undefined
    ? { reason: "ToolchainMissing" }
    : { selectedClass, flavour: item.flavour };
}

export function normalizeGrant(
  selection: Selection,
  request: AcquireRequest,
  effectivePriority: AdmissionPriority,
): AdmissionGrant {
  return {
    ...selection,
    ttlS: Math.min(request.ttlS, selection.selectedClass.maxTtlS),
    effectivePriority,
    preemptible: isKindPreemptibility({ kind: request.kind, preemptible: true }),
  };
}

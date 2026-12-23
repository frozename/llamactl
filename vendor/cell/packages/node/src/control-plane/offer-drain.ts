import {
  CONTRACT_VERSION,
  DrainRequestSchema,
  isOfferedKind,
  OfferRequestSchema,
  type SandboxOffer,
  SandboxOfferSchema,
} from "@cell/contract";

import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { ControlPlane, ControlPlaneDependencies } from "./types.js";

import { type ControlAuth, reply } from "./auth.js";

type Catalogue = { get(): AdmissionCatalogue; set(value: boolean): void };

export function createCatalogue(deps: ControlPlaneDependencies, closed: AbortSignal): Catalogue {
  let draining = deps.initialDraining;
  return {
    get(): AdmissionCatalogue {
      const current = deps.admission.catalogue();
      return {
        ...current,
        enabled: current.enabled && !closed.aborted,
        draining: draining ?? current.draining,
      };
    },
    set(value: boolean): void {
      draining = value;
    },
  };
}

export function offerDrainHandlers(
  auth: ControlAuth,
  deps: ControlPlaneDependencies,
  catalogue: Catalogue,
  wakeAdmission: (draining: boolean) => void,
  pool: () => SandboxOffer["pool"],
): Pick<ControlPlane, "offer" | "drain"> {
  return {
    // §3.3: "offer and list are queries. events is a subscription. All other procedures are mutations."
    offer: auth.client("sandbox.offer", OfferRequestSchema, () => {
      const { enabled, draining, classes, flavours } = catalogue.get();
      // §3.4: "Do not advertise a class using a reserved policy or substitute another policy to grant the request."
      const offered = classes.filter(
        ({ kind, network }) => isOfferedKind(kind) && network.runtime === "none",
      );
      return reply(
        SandboxOfferSchema.parse({
          ...deps.hostReport(),
          node: deps.node,
          enabled,
          draining,
          classes: offered,
          kinds: [...new Set(offered.map(({ kind }) => kind))],
          flavours: flavours.map(({ flavour }) => flavour),
          toolchains: { bun: [...new Set(flavours.flatMap(({ bun }) => bun))] },
          pool: pool(),
          contract: CONTRACT_VERSION,
        }),
      );
    }),
    drain: auth.operator(DrainRequestSchema, ({ draining }) => {
      // §3.3: "Drain stops new grants (Draining) without releasing active leases."
      catalogue.set(draining);
      // §3.4: "Also refuse an already queued request immediately if the node becomes disabled or starts draining, in that order."
      wakeAdmission(draining);
      return reply({ draining });
    }),
  };
}

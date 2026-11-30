import { MACHINE_PROFILES } from "@llamactl/core";
import { z } from "zod";

export const SERVER_SLUG = "llamactl";

export const PROFILE_ENUM = z.enum(MACHINE_PROFILES);
export const PRESET_ENUM = z.enum(["best", "vision", "balanced", "fast"]);

/** Adds `qualificationStage` only for rels the router treats as risky, so an
 *  unflagged row serialises byte-identically to before (#518). Stage lookup
 *  and overlay rules stay in core (`catalogQualificationStages`). */
export function withQualificationStage<Row extends { rel: string }>(
  row: Row,
  stages: ReadonlyMap<string, string>,
): Row | (Row & { qualificationStage: string }) {
  const stage = stages.get(row.rel);
  return stage === "experimental" || stage === "degraded"
    ? { ...row, qualificationStage: stage }
    : row;
}

export type WorkloadDeleteDryRunResult = {
  dryRun: true;
  found: boolean;
  kind: "ModelRun" | "ModelHost" | null;
  node: string | null;
  rel: string | null;
  message: string;
};

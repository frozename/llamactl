import { z } from "zod";

export const DataPlaneVerbSchema = z.enum([
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "prepare",
  "exec",
  "run",
  "signal",
  "git-in",
  "sync-out",
  "fs",
  "attach",
  "gc",
]);

export type DataPlaneVerb = z.infer<typeof DataPlaneVerbSchema>;

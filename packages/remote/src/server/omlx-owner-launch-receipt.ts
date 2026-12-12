import { createHmac, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../safe-fs.js";
import { OmlxLaunchBuildSchema } from "./omlx-cache-launch.js";
import { omlxCredentialDigest } from "./omlx-owner-credential.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ReceiptSchema = z.strictObject({
  version: z.literal(1),
  proof: digest,
  state: digest,
  build: OmlxLaunchBuildSchema,
  journal: digest,
  generation: digest,
  launch: digest,
  credential: digest,
  signing: digest,
  runtime: z.strictObject({
    workload: z.string().min(1),
    specDigest: digest,
    pid: z.number().int().min(2).max(2_147_483_647),
    birthId: z.string().min(1),
  }),
});

export type OmlxOwnerLaunchReceipt = z.infer<typeof ReceiptSchema>;
const NAME = "llamactl-native-owner.json";

function ownedPrivate(stat: { uid: number; mode: number }): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

function privateBase(base: string): boolean {
  const stat = lstatSync(base);
  return stat.isDirectory() && ownedPrivate(stat);
}

export function readOmlxOwnerLaunchReceipt(base: string): OmlxOwnerLaunchReceipt | undefined {
  try {
    if (!privateBase(base)) return undefined;
    const fd = openSync(
      join(base, NAME),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !ownedPrivate(stat) || stat.nlink !== 1 || stat.size > 65_536)
        return undefined;
      return ReceiptSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function writeOmlxOwnerLaunchReceipt(base: string, receipt: OmlxOwnerLaunchReceipt): void {
  if (!privateBase(base)) return;
  const pending = join(base, `.${NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify(ReceiptSchema.parse(receipt)) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(pending, join(base, NAME));
  } finally {
    rmSync(pending, { force: true });
  }
}

export function omlxOwnerLaunchProof(
  receipt: Omit<OmlxOwnerLaunchReceipt, "proof">,
  apiKey: string,
): string {
  return createHmac("sha256", apiKey)
    .update("llamactl/omlx-owner-launch-v1\0")
    .update(
      JSON.stringify(receipt, (_key, value: unknown) =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
            )
          : value,
      ),
    )
    .digest("hex");
}

export function writeVerifiedOmlxOwnerLaunchReceipt(
  base: string,
  launch: Pick<OmlxOwnerLaunchReceipt, "runtime" | "launch" | "build" | "state" | "signing">,
  apiKey: string,
  authority: () => { journal: string | undefined; generation: string | undefined },
): void {
  try {
    const { journal, generation } = authority();
    if (journal === undefined || generation === undefined) return;
    const receipt = {
      ...launch,
      version: 1,
      journal,
      generation,
      credential: omlxCredentialDigest(apiKey),
    } satisfies Omit<OmlxOwnerLaunchReceipt, "proof">;
    writeOmlxOwnerLaunchReceipt(base, { ...receipt, proof: omlxOwnerLaunchProof(receipt, apiKey) });
  } catch {
    // An unavailable receipt makes a future owner restart require relaunch.
  }
}

import { z } from "zod";

import { type SandboxEvent, SandboxEventSchema } from "./control-plane.js";

// This is a contract descriptor, not a transport configuration or a wire envelope.
export const TrpcPinDescriptorSchema = z.strictObject({
  transport: z.literal("https"),
  rpcVersion: z.literal(11),
  trackedSseVersion: z.literal("11.19.0"),
  tlsPin: z.literal("leaf-public-key"),
});

export const SandboxEventSequenceSchema = z.array(SandboxEventSchema).refine((events) => {
  const first = events[0];
  const ids = new Set(events.map(({ id }) => id));
  return (
    ids.size === events.length &&
    events.every(({ node, client }) => node === first?.node && client === first.client)
  );
}, "Expected unique cursors in a single node/client sequence");

/** Select replay from the caller's retained sequence in its original order, before live delivery. */
export function replaySandboxEvents(
  retained: readonly SandboxEvent[],
  lastEventId?: string,
): SandboxEvent[] {
  if (lastEventId === undefined) return [];
  const events = SandboxEventSequenceSchema.parse(retained);
  const index = events.findIndex(({ id }) => id === lastEventId);
  if (index < 0) throw new TypeError("Event cursor is not retained or visible");
  return events.slice(index + 1);
}

const beforePrepare = ["sandbox.acquire", "hello", "sync-plan", "sync-apply"] as const;
const acquire = beforePrepare[0];
const release = "sandbox.release";
const cliStep = z.enum([...beforePrepare, "prepare", "exec", release]);
type CliStep = z.infer<typeof cliStep>;

function followsAttempt(steps: readonly CliStep[], expected: readonly CliStep[]): boolean {
  return steps.length <= expected.length && steps.every((step, index) => step === expected[index]);
}

// A partial data-plane prefix means the last attempted step failed. Release still follows.
export const CliStepSequenceSchema = z.array(cliStep).refine((steps) => {
  if (steps.length === 1) return steps[0] === acquire;
  if (steps.length < 3 || steps.at(-1) !== release) return false;
  const attempt = steps.slice(0, -1);
  return (
    followsAttempt(attempt, [...beforePrepare, "exec"]) ||
    followsAttempt(attempt, [...beforePrepare, "prepare", "exec"])
  );
}, "Expected an ordered CLI attempt with release after a grant");

export type TrpcPinDescriptor = z.infer<typeof TrpcPinDescriptorSchema>;
export type CliStepSequence = z.infer<typeof CliStepSequenceSchema>;

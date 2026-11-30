import type { LocalEngineDispatch } from "@llamactl/core/residency/engine-forwarder";

import { readBoundedText } from "@llamactl/fleet-supervisor/peer-fetch";
import { z } from "zod";

const slots = z
  .array(z.object({ id: z.number().int().nonnegative(), is_processing: z.boolean() }))
  .min(1)
  .max(256);

async function slotState(
  endpoint: URL,
  hard: AbortSignal,
  transport: typeof fetch,
  requireSingleSlot: boolean,
): Promise<"idle" | "busy" | undefined> {
  const signal = AbortSignal.any([hard, AbortSignal.timeout(1000)]);
  try {
    const response = await transport(endpoint, { signal, redirect: "error" });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body: unknown = JSON.parse(
      await readBoundedText(response, 2 * 1024 * 1024, "engine slots"),
    );
    const parsed = slots.safeParse(body);
    if (
      signal.aborted ||
      !parsed.success ||
      (requireSingleSlot && parsed.data.length !== 1) ||
      new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length
    )
      return undefined;
    return parsed.data.some((slot) => slot.is_processing) ? "busy" : "idle";
  } catch {
    return undefined;
  }
}

export async function cancelLlamaCppStream(
  dispatch: LocalEngineDispatch,
  hard: AbortSignal,
  closeTransport: () => Promise<void>,
  transport: typeof fetch = fetch,
  requireSingleSlot = false,
): Promise<boolean | undefined> {
  const generationAvailable = (): boolean => !hard.aborted && dispatch.stillOwnsTarget?.() === true;
  const endpoint = new URL("/slots", dispatch.target);
  // An engine without verifiable slot state can still settle by draining normally.
  if (
    !generationAvailable() ||
    (await slotState(endpoint, hard, transport, requireSingleSlot)) !== "busy"
  )
    return undefined;
  if (!generationAvailable()) return undefined;
  await closeTransport();
  // Closing the HTTP stream does not itself prove the model released its slot.
  while (generationAvailable()) {
    if ((await slotState(endpoint, hard, transport, requireSingleSlot)) === "idle")
      return generationAvailable();
    await Bun.sleep(100);
  }
  return false;
}

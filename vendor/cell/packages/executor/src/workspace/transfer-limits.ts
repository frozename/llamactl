import { MAX_TRANSFER_BYTES } from "@cell/contract";

export const maxArchiveWireBytes = MAX_TRANSFER_BYTES;
/** Cumulative expanded payload, excluding tar framing and PAX metadata. */
export const maxEntryPayloadBytes = MAX_TRANSFER_BYTES;
export const maxPaxMetadataBytes = 1024 * 1024;

// Node quota for the buffered reader. Even empty members retain an entry and a path.
export const maxArchiveEntries = 100_000;

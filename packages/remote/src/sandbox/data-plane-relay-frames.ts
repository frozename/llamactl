import { posix } from "node:path";
import { z } from "zod";

export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
export const COMMAND_PATTERN = /^[a-z][a-z-]{0,31}$/;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_HEADER_BYTES = 64 * 1024;
export const MAX_SOCKET_PATH_BYTES = 100;

export const HEADER = 1;
export const STDIN = 2;
export const STDIN_EOF = 3;
export const STDOUT = 4;
export const STDERR = 5;
export const EXIT = 6;

type FrameType =
  | typeof HEADER
  | typeof STDIN
  | typeof STDIN_EOF
  | typeof STDOUT
  | typeof STDERR
  | typeof EXIT;
export interface Frame {
  type: FrameType;
  payload: Uint8Array;
}

const prefixBytes = 5;

export const RelayHeaderSchema = z.strictObject({
  v: z.literal(1),
  clientId: z.string().regex(CLIENT_ID_PATTERN),
  originalCommand: z.string().regex(COMMAND_PATTERN),
});
export type RelayHeader = z.infer<typeof RelayHeaderSchema>;

function validSize(type: FrameType, length: number): boolean {
  switch (type) {
    case HEADER:
      return length <= MAX_HEADER_BYTES;
    case STDIN_EOF:
      return length === 0;
    case EXIT:
      return length === 1;
    case STDIN:
    case STDOUT:
    case STDERR:
      return length <= MAX_FRAME_BYTES;
  }
}

export function encodeFrame(type: FrameType, payload: Uint8Array): Uint8Array {
  if (!validSize(type, payload.length)) {
    throw new Error("Invalid data-plane relay frame length");
  }
  const result = Buffer.alloc(prefixBytes + payload.length);
  result.writeUInt8(type);
  result.writeUInt32BE(payload.length, 1);
  result.set(payload, prefixBytes);
  return result;
}

function isFrameType(type: number): type is FrameType {
  return (
    type === HEADER ||
    type === STDIN ||
    type === STDIN_EOF ||
    type === STDOUT ||
    type === STDERR ||
    type === EXIT
  );
}

export class FrameDecoder {
  private readonly prefix = Buffer.alloc(prefixBytes);
  private frame: Frame | undefined;
  private offset = 0;

  private readPrefix(): Frame {
    const type = this.prefix.readUInt8();
    const length = this.prefix.readUInt32BE(1);
    if (!isFrameType(type) || !validSize(type, length)) {
      throw new Error("Invalid data-plane relay frame");
    }
    return { type, payload: new Uint8Array(length) };
  }

  *read(chunk: Uint8Array): Generator<Frame> {
    let position = 0;
    while (position < chunk.length) {
      const target = this.frame?.payload ?? this.prefix;
      const length = Math.min(chunk.length - position, target.length - this.offset);
      target.set(chunk.subarray(position, position + length), this.offset);
      this.offset += length;
      position += length;
      if (this.offset < target.length) {
        continue;
      }
      this.offset = 0;
      this.frame ??= this.readPrefix();
      if (target === this.frame.payload || this.frame.payload.length === 0) {
        const complete = this.frame;
        this.frame = undefined;
        yield complete;
      }
    }
  }
}

export function dataPlaneSocketPath(cellRoot: string): string {
  return posix.join(cellRoot, "run", "dp.sock");
}

// Mirrors Cell's encodeDataPlaneError so forced-command refusals need no service imports.
const errors = {
  header: ["reject", "Invalid request header", 65],
  lease: ["lease_invalid", "Invalid lease", 65],
  backend: ["unavailable", "Backend unavailable", 69],
  disabled: ["unavailable", "Sandbox disabled", 69],
  reissue: [
    "unavailable",
    "Forced command has no agent directory; re-issue its authorized_keys line",
    69,
  ],
} as const;

export function relayError(key: keyof typeof errors): { line: string; exit: 65 | 69 } {
  const [code, message, exit] = errors[key];
  return { line: `@@SANDBOX-ERR ${code} ${message}@@\n`, exit };
}

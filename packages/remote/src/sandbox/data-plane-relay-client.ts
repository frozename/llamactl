import type { ReadableStreamDefaultReader } from "node:stream/web";

import { Socket } from "node:net";

import { lstatSync } from "../safe-fs.js";
import {
  encodeFrame,
  EXIT,
  FrameDecoder,
  HEADER,
  MAX_FRAME_BYTES,
  MAX_SOCKET_PATH_BYTES,
  relayError,
  STDERR,
  STDIN,
  STDIN_EOF,
  STDOUT,
} from "./data-plane-relay-frames.js";

export {
  CLIENT_ID_PATTERN,
  COMMAND_PATTERN,
  dataPlaneSocketPath,
  relayError,
} from "./data-plane-relay-frames.js";

type Sink = (bytes: Uint8Array) => void;
interface RelayOptions {
  socketPath: string;
  clientId: string;
  originalCommand: string;
  stdin: ReadableStream<Uint8Array>;
  writeOut: Sink;
  writeErr: Sink;
}

function isOwnedSocket(path: string): boolean {
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) {
    return false;
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isSocket() === true && info.uid === process.getuid?.();
}

function write(socket: Socket, frame: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(frame, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function sendInput(
  socket: Socket,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  { clientId, originalCommand }: RelayOptions,
): Promise<void> {
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, clientId, originalCommand }));
  await write(socket, encodeFrame(HEADER, header));
  for (;;) {
    const next = await reader.read();
    if (socket.destroyed) {
      return;
    }
    if (next.done) {
      await write(socket, encodeFrame(STDIN_EOF, new Uint8Array()));
      return;
    }
    for (let offset = 0; offset < next.value.length; offset += MAX_FRAME_BYTES) {
      await write(
        socket,
        encodeFrame(STDIN, next.value.subarray(offset, offset + MAX_FRAME_BYTES)),
      );
    }
  }
}

function readReply(
  socket: Socket,
  { writeOut, writeErr }: RelayOptions,
): Promise<number | undefined> {
  const decoder = new FrameDecoder();
  return new Promise((resolve) => {
    socket.once("close", () => {
      resolve(undefined);
    });
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const { type, payload } of decoder.read(chunk)) {
          switch (type) {
            case STDOUT:
              writeOut(payload);
              break;
            case STDERR:
              writeErr(payload);
              break;
            case EXIT:
              resolve(payload[0]);
              return;
            case HEADER:
            case STDIN:
            case STDIN_EOF:
              throw new Error("Unexpected data-plane relay reply frame");
          }
        }
      } catch {
        socket.destroy();
      }
    });
  });
}

async function exchange(options: RelayOptions): Promise<number | undefined> {
  const socket = new Socket();
  const reply = readReply(socket, options);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    socket.once("connect", () => {
      try {
        reader = options.stdin.getReader();
        void sendInput(socket, reader, options).catch(() => socket.destroy());
      } catch {
        socket.destroy();
      }
    });
    socket.connect(options.socketPath);
    return await reply;
  } finally {
    socket.destroy();
    if (reader !== undefined) {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

export async function relayDataPlane(options: RelayOptions): Promise<number> {
  try {
    if (isOwnedSocket(options.socketPath)) {
      const code = await exchange(options);
      if (code !== undefined) {
        return code;
      }
    }
  } catch {
    // The transport may disappear between the ownership check and connect.
  }
  const { line, exit } = relayError("backend");
  options.writeErr(new TextEncoder().encode(line));
  return exit;
}

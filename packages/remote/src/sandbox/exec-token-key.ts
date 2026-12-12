import { constants, open } from "../safe-fs.js";

async function openKeyFile(path: string): ReturnType<typeof open> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("Could not open exec token key file");
  }
}

// D33 shares this reader. Replace the mirror when Cell exports loadExecTokenKey.
export async function readExecTokenKey(path: string): Promise<Uint8Array> {
  const file = await openKeyFile(path);
  try {
    const details = await file.stat();
    if (!details.isFile() || (details.mode & 0o077) !== 0 || details.uid !== process.getuid?.()) {
      throw new Error("Exec token key file must be a private regular file owned by the node user");
    }
    const buffer = new Uint8Array(4097);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length < 32 || length > 4096) {
      throw new Error("Exec token key must contain 32 to 4096 bytes");
    }
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

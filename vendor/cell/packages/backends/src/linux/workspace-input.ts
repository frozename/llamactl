import { SyncLeaseInvalid, SyncReject } from "@cell/executor";

import {
  type InstallEntry,
  maxHeaderBytes,
  parseBatch,
  publicationPermitByte,
  type WorkspaceBatch,
} from "./workspace-protocol.js";

export class WorkspaceInput {
  private readonly reader;
  private pending: Uint8Array = new Uint8Array(0);
  private cancelled = false;

  constructor(stream: ReadableStream<Uint8Array> = Bun.stdin.stream()) {
    this.reader = stream.getReader();
  }

  check(): void {
    if (this.cancelled) throw new SyncLeaseInvalid();
  }

  async beginPublication(): Promise<void> {
    const permit = await this.readExact(1);
    if (permit[0] !== publicationPermitByte || this.pending.length !== 0) throw new SyncReject();
    void this.reader.read().then(
      () => {
        this.cancelled = true;
      },
      () => {
        this.cancelled = true;
      },
    );
  }

  async readBatch(): Promise<WorkspaceBatch> {
    const length = await this.readLength();
    if (length > maxHeaderBytes) throw new SyncReject();
    const header = await this.readExact(length);
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header));
    } catch {
      throw new SyncReject();
    }
    return parseBatch(value);
  }

  async expectEntry(entry: InstallEntry): Promise<void> {
    const path = Buffer.from(entry.path);
    if ((await this.readLength()) !== path.length) throw new SyncReject();
    if (!path.equals(await this.readExact(path.length))) throw new SyncReject();
    if ((await this.readLength()) !== entry.size) throw new SyncReject();
  }

  async *bytes(size: number): AsyncGenerator<Uint8Array> {
    let left = size;
    while (left > 0) {
      await this.fill();
      const length = Math.min(this.pending.length, left);
      const value = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length);
      left -= length;
      yield value;
    }
  }

  private async readLength(): Promise<number> {
    const raw = await this.readExact(4);
    return new DataView(raw.buffer).getUint32(0);
  }

  private async readExact(size: number): Promise<Uint8Array> {
    const result = new Uint8Array(size);
    let offset = 0;
    for await (const chunk of this.bytes(size)) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  private async fill(): Promise<void> {
    if (this.pending.length > 0) return;
    const item = await this.reader.read();
    if (item.done) throw new SyncLeaseInvalid();
    this.pending = item.value;
  }
}

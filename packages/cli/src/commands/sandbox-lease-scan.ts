// Finds one lease in a `sandbox.list` reply without holding the reply whole. The node keeps every
// lease row a client ever had, so the reply grows with history; only one entry and the small
// envelope around the list are ever buffered, and each entry is still validated in full.
import { type Lease, LeaseSchema } from "@cell/contract";
import { decodeWireJson, DeferError } from "@cell/sdk";
import { z } from "zod";

const envelopeChars = 4096;
const entryChars = 64 * 1024;
const envelope = z.strictObject({ result: z.strictObject({ data: z.tuple([]) }) });

type ListPosition = "start" | "entry" | "comma";

class LeaseScan {
  private depth = 0;
  private quoted = false;
  private escaped = false;
  private list: ListPosition | undefined;
  private frame = "";
  private entry = "";
  private found: Lease[] = [];

  constructor(
    private readonly client: string,
    private readonly leaseId: string,
  ) {}

  push(text: string): void {
    for (const char of text) this.step(char);
  }

  finish(): Lease | undefined {
    if (this.quoted || this.depth !== 0 || this.list !== undefined || this.found.length > 1) {
      throw new DeferError("transport");
    }
    envelope.parse(decodeWireJson(this.frame));
    return this.found[0];
  }

  private step(char: string): void {
    if (this.quoted || char === '"') {
      this.string(char);
    } else if (this.list !== undefined && this.depth === 3) {
      this.between(char);
    } else if (char === "[" && this.depth === 2) {
      this.list = "start";
      this.depth = 3;
      this.write(char);
    } else {
      this.structure(char);
    }
  }

  private string(char: string): void {
    if (!this.quoted) this.quoted = true;
    else if (this.escaped) this.escaped = false;
    else if (char === "\\") this.escaped = true;
    else if (char === '"') this.quoted = false;
    this.write(char);
  }

  private structure(char: string): void {
    if (char === "{" || char === "[") {
      this.depth++;
      this.write(char);
      return;
    }
    this.write(char);
    if (char !== "}" && char !== "]") return;
    this.depth--;
    if (this.list !== undefined && this.depth === 3) this.settle();
  }

  // Inside the list only entries, commas and whitespace are allowed, so the envelope stays small.
  private between(char: string): void {
    if (/\s/u.test(char)) return;
    if (char === "{" && this.list !== "comma") {
      this.list = "comma";
      this.depth = 4;
      this.write(char);
    } else if (char === "," && this.list === "comma") {
      this.list = "entry";
    } else if (char === "]" && this.list !== "entry") {
      this.list = undefined;
      this.depth = 2;
      this.write(char);
    } else {
      throw new DeferError("transport");
    }
  }

  private write(char: string): void {
    if (this.depth >= 4) {
      this.entry += char;
      if (this.entry.length > entryChars) throw new DeferError("transport");
    } else {
      this.frame += char;
      if (this.frame.length > envelopeChars) throw new DeferError("transport");
    }
  }

  private settle(): void {
    const lease = LeaseSchema.parse(decodeWireJson(this.entry));
    this.entry = "";
    if (lease.client !== this.client) throw new DeferError("transport");
    if (lease.leaseId === this.leaseId) this.found.push(lease);
  }
}

/** The listed lease with this ID, or undefined; a malformed or cross-client reply throws. */
export async function scanLeaseReply(
  body: ReadableStream<Uint8Array>,
  client: string,
  leaseId: string,
): Promise<Lease | undefined> {
  const scan = new LeaseScan(client, leaseId);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      scan.push(text.decode(value, { stream: true }));
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  scan.push(text.decode());
  return scan.finish();
}

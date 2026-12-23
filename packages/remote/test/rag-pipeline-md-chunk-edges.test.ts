import { describe, expect, test } from "bun:test";

import type { RawDoc } from "../src/rag/pipeline/types.js";

import {
  chunkMarkdown,
  markdownChunkTransform,
} from "../src/rag/pipeline/transforms/markdown-chunk.js";

const doc = (content: string): RawDoc => ({ id: "d", content, metadata: {} });
const spec = (
  o: Partial<{ chunk_size: number; overlap: number; preserve_headings: boolean }> = {},
): { chunk_size: number; overlap: number; preserve_headings: boolean } => ({
  chunk_size: 800,
  overlap: 0,
  preserve_headings: true,
  ...o,
});

async function collect(inputs: RawDoc[], specRaw: unknown): Promise<RawDoc[]> {
  async function* source(): AsyncGenerator<RawDoc, void, unknown> {
    await Promise.resolve();
    for (const d of inputs) yield d;
  }
  const out: RawDoc[] = [];
  for await (const d of markdownChunkTransform.transform(source(), specRaw)) {
    out.push(d);
  }
  return out;
}

describe("markdown chunker edge cases", () => {
  test("heading grammar: #NoSpace, 7 hashes, empty and tabbed titles", () => {
    expect(chunkMarkdown(doc("#NoSpace\n\nbody"), spec())).toEqual([
      { content: "#NoSpace\n\nbody", headingPath: [] },
    ]);
    expect(chunkMarkdown(doc("####### Seven\n\nbody"), spec())).toEqual([
      { content: "####### Seven\n\nbody", headingPath: [] },
    ]);
    expect(chunkMarkdown(doc("## \n\nbody"), spec())).toEqual([
      { content: "##\n\nbody", headingPath: [] },
    ]);
    expect(chunkMarkdown(doc("##\tTabbed\n\nbody"), spec())).toEqual([
      { content: "# Tabbed\n\nbody", headingPath: ["Tabbed"] },
    ]);
  });

  test("depth-numbered prefix skips missing levels; empty heading is body", () => {
    expect(chunkMarkdown(doc("# A\n\n### C\n\nbody"), spec())).toEqual([
      { content: "# A", headingPath: ["A"] },
      { content: "# A > ## C\n\nbody", headingPath: ["A", "C"] },
    ]);
  });

  test("same or shallower heading pops the stack", () => {
    expect(chunkMarkdown(doc("# A\n\n## B\n\nb\n\n## C\n\nc\n\n# D\n\nd"), spec())).toEqual([
      { content: "# A", headingPath: ["A"] },
      { content: "# A > ## B\n\nb", headingPath: ["A", "B"] },
      { content: "# A > ## C\n\nc", headingPath: ["A", "C"] },
      { content: "# D\n\nd", headingPath: ["D"] },
    ]);
  });

  test("heading-only doc emits the anchor, or nothing without headings", () => {
    expect(chunkMarkdown(doc("# Title"), spec())).toEqual([
      { content: "# Title", headingPath: ["Title"] },
    ]);
    expect(chunkMarkdown(doc("# Title"), spec({ preserve_headings: false }))).toEqual([]);
  });

  test("preface before the first heading becomes its own chunk", () => {
    expect(chunkMarkdown(doc("preface\n\n# A\n\nbody"), spec())).toEqual([
      { content: "preface", headingPath: [] },
      { content: "# A\n\nbody", headingPath: ["A"] },
    ]);
  });

  test("an oversized lone paragraph is kept whole", () => {
    expect(chunkMarkdown(doc("x".repeat(50)), spec({ chunk_size: 10 }))).toEqual([
      { content: "x".repeat(50), headingPath: [] },
    ]);
  });

  test("the heading prefix counts against the chunk budget", () => {
    expect(chunkMarkdown(doc("# Head\n\naaaa\n\nbbbb"), spec({ chunk_size: 16 }))).toEqual([
      { content: "# Head\n\naaaa", headingPath: ["Head"] },
      { content: "# Head\n\nbbbb", headingPath: ["Head"] },
    ]);
  });

  test("overlap carries a strict tail; no tail when length equals overlap", () => {
    expect(
      chunkMarkdown(
        doc("aaaaaaaaaa\n\nbbbbbbbbbb\n\ncccccccccc"),
        spec({ chunk_size: 15, overlap: 4 }),
      ),
    ).toEqual([
      { content: "aaaaaaaaaa", headingPath: [] },
      { content: "aaaa\n\nbbbbbbbbbb", headingPath: [] },
      { content: "bbbb\n\ncccccccccc", headingPath: [] },
    ]);
    expect(chunkMarkdown(doc("aaaa\n\nbbbb"), spec({ chunk_size: 5, overlap: 4 }))).toEqual([
      { content: "aaaa", headingPath: [] },
      { content: "bbbb", headingPath: [] },
    ]);
  });

  test("CRLF input is normalized before chunking", () => {
    expect(
      chunkMarkdown(doc("# A\r\n\r\nbody one\r\n\r\nbody two"), spec({ chunk_size: 12 })),
    ).toEqual([
      { content: "# A\n\nbody one", headingPath: ["A"] },
      { content: "# A\n\nbody two", headingPath: ["A"] },
    ]);
  });

  test("transform rewrites ids, chunk metadata and heading_path", async () => {
    const chunks = await collect(
      [
        {
          id: "x",
          content: "# A\n\none\n\n## B\n\ntwo",
          metadata: { chunk_n: 99, total_chunks: 99, heading_path: "stale", src: "fs" },
        },
      ],
      { kind: "markdown-chunk", chunk_size: 800, overlap: 0 },
    );
    expect(chunks).toEqual([
      {
        id: "x#0",
        content: "# A\n\none",
        metadata: { src: "fs", chunk_n: 0, total_chunks: 2, heading_path: ["A"] },
      },
      {
        id: "x#1",
        content: "# A > ## B\n\ntwo",
        metadata: { src: "fs", chunk_n: 1, total_chunks: 2, heading_path: ["A", "B"] },
      },
    ]);
  });
});

// Pins the json-output rules that json-output.test.ts leaves open: fence
// preference and `json` prefix stripping, the outermost brace-slice
// fallback, the schema enum/integer/array/required/nested rules, and
// runJsonOutput's scoring (json_score fraction, reasoning_content
// fallback, raw text passthrough). Part of #335.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  extractJsonPayload,
  type JsonSchema,
  runJsonOutput,
  validateJsonAgainstSchema,
} from "../src/runners/json-output.js";

const originalFetch = globalThis.fetch;

function completionResponse(content: string | null, reasoningContent: string | null): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content, reasoning_content: reasoningContent } }],
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

function queueCompletions(responses: Response[]): void {
  let index = 0;
  const stub = (() => {
    const next = responses[index] ?? completionResponse(null, null);
    index += 1;
    return Promise.resolve(next);
  }) as unknown as typeof globalThis.fetch;
  globalThis.fetch = stub;
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("fence rules", () => {
  test("a complete fence wins over braces in the surrounding prose", () => {
    // The fence holds no braces, so {"decoy": 1} is the brace slice and
    // parses on its own; only fence-first ordering yields [1].
    expect(extractJsonPayload('prose {"decoy": 1} ```json\n[1]\n``` tail')).toEqual([1]);
  });

  test("strips the json fence prefix case-insensitively and accepts a bare fence", () => {
    expect(extractJsonPayload('```JSON\n{"kept": 2}\n```')).toEqual({ kept: 2 });
    expect(extractJsonPayload('```\n{"kept": 2}\n```')).toEqual({ kept: 2 });
  });

  test("a malformed fence never falls back to prose braces", () => {
    // The fence holds no braces, so a brace-slice fallback would parse
    // {"decoy": 1}; null proves the bad fence ends the search.
    expect(extractJsonPayload('prose {"decoy": 1} ```json\nnot json\n```')).toBeNull();
  });

  test("an unterminated fence falls back to the brace slice", () => {
    expect(extractJsonPayload('```json\n{"kept": 2}')).toEqual({ kept: 2 });
  });
});

describe("brace-slice rules", () => {
  test("parses bare scalar and array payloads with no braces to slice", () => {
    expect(extractJsonPayload("[1, 2]")).toEqual([1, 2]);
    expect(extractJsonPayload("true")).toBe(true);
  });

  test("slices the outermost {...} and drops trailing prose", () => {
    expect(extractJsonPayload('{"kept": 2} Hope that helps')).toEqual({ kept: 2 });
  });

  test("keeps nested objects inside the outermost slice", () => {
    expect(extractJsonPayload('before {"outer": {"inner": [1, 2]}} after')).toEqual({
      outer: { inner: [1, 2] },
    });
  });

  test("braces inside strings do not break the slice", () => {
    expect(extractJsonPayload('{"kept": "}"}')).toEqual({ kept: "}" });
  });

  test("returns null when braces never close or are absent", () => {
    expect(extractJsonPayload('partial {"kept": 2')).toBeNull();
    expect(extractJsonPayload("no json here")).toBeNull();
  });
});

describe("schema rules", () => {
  const enumSchema: JsonSchema = { enum: ["person", "place", "org"] };

  test("enum accepts only its exact member strings", () => {
    expect(validateJsonAgainstSchema("person", enumSchema)).toBe(true);
    expect(validateJsonAgainstSchema("PERSON", enumSchema)).toBe(false);
    expect(validateJsonAgainstSchema("location", enumSchema)).toBe(false);
  });

  test("enum rejects deliberately mistyped values carried as unknown", () => {
    const mistyped: unknown[] = [1, 0, true, null, ["person"], { type: "person" }];
    for (const value of mistyped) {
      expect(validateJsonAgainstSchema(value, enumSchema)).toBe(false);
    }
  });

  test("integer accepts only whole finite numbers", () => {
    const integer: JsonSchema = { type: "integer" };
    expect(validateJsonAgainstSchema(2, integer)).toBe(true);
    expect(validateJsonAgainstSchema(2.5, integer)).toBe(false);
    expect(validateJsonAgainstSchema("2", integer)).toBe(false);
    expect(validateJsonAgainstSchema(Number.NaN, integer)).toBe(false);
    expect(validateJsonAgainstSchema(Number.POSITIVE_INFINITY, integer)).toBe(false);
  });

  test("number rejects NaN, Infinity and numeric strings", () => {
    const number: JsonSchema = { type: "number" };
    expect(validateJsonAgainstSchema(2.5, number)).toBe(true);
    expect(validateJsonAgainstSchema(Number.NaN, number)).toBe(false);
    expect(validateJsonAgainstSchema(Number.POSITIVE_INFINITY, number)).toBe(false);
    expect(validateJsonAgainstSchema("2.5", number)).toBe(false);
  });

  test("array validates every item and accepts the empty array", () => {
    const strings: JsonSchema = { type: "array", items: { type: "string" } };
    expect(validateJsonAgainstSchema([], strings)).toBe(true);
    expect(validateJsonAgainstSchema(["a", "b"], strings)).toBe(true);
    expect(validateJsonAgainstSchema(["a", 1], strings)).toBe(false);
    expect(validateJsonAgainstSchema("ab", strings)).toBe(false);
  });

  test("object enforces required keys and nested property types", () => {
    const report: JsonSchema = {
      type: "object",
      required: ["code", "context"],
      properties: {
        code: { type: "string" },
        context: {
          type: "object",
          required: ["line"],
          properties: { line: { type: "integer" } },
        },
      },
    };
    expect(validateJsonAgainstSchema({ code: "X", context: { line: 3 } }, report)).toBe(true);
    expect(validateJsonAgainstSchema({ context: { line: 3 } }, report)).toBe(false);
    expect(validateJsonAgainstSchema({ code: "X" }, report)).toBe(false);
    expect(validateJsonAgainstSchema({ code: "X", context: { line: "3" } }, report)).toBe(false);
    expect(
      validateJsonAgainstSchema({ code: "X", context: { line: 3 }, extra: true }, report),
    ).toBe(true);
  });

  test("object schema rejects null and arrays", () => {
    const obj: JsonSchema = { type: "object", required: ["a"] };
    expect(validateJsonAgainstSchema(null, obj)).toBe(false);
    expect(validateJsonAgainstSchema([], obj)).toBe(false);
    expect(validateJsonAgainstSchema({ a: 1 }, obj)).toBe(true);
    // With no required keys, only the array guard rejects [].
    const bare: JsonSchema = { type: "object" };
    expect(validateJsonAgainstSchema([], bare)).toBe(false);
    expect(validateJsonAgainstSchema({}, bare)).toBe(true);
  });
});

describe("runJsonOutput scoring rules", () => {
  const validEntities = '{"entities":[{"name":"Apple Inc.","type":"org"}]}';
  const validChangelog =
    '{"version":"2.4.0","date":"2026-04-12","entries":[{"kind":"fix","text":"prevent crash"}]}';
  const validRecipe =
    '{"title":"Pancakes","ingredients":[{"name":"flour","amount":"2 cups"}],"steps":["mix"]}';
  const validErrorReport =
    '{"code":"DB_TIMEOUT","severity":"high","context":{"file":"src/api/users.ts","line":142}}';
  const validContact =
    '{"name":"Alex Cordeiro","emails":["alex@example.com"],"social":{"github":"alexcorde","mastodon":"@alex@hachyderm.io"}}';

  test("scores one when every prompt answers validly and text stays raw", async () => {
    queueCompletions([
      completionResponse(`Sure!\n\`\`\`json\n${validEntities}\n\`\`\``, null),
      completionResponse(validChangelog, null),
      completionResponse(validRecipe, null),
      completionResponse(validErrorReport, null),
      completionResponse(validContact, null),
    ]);
    const result = await runJsonOutput("http://127.0.0.1:1");
    expect(result.json_score).toBe(1);
    expect(result.prompts).toHaveLength(5);
    expect(result.prompts.every((prompt) => prompt.valid)).toBe(true);
    expect(result.prompts[0]?.text).toContain("Sure!");
    expect(result.prompts[0]?.parsed).toEqual({
      entities: [{ name: "Apple Inc.", type: "org" }],
    });
  });

  test("scores the fraction of schema-valid prompts", async () => {
    queueCompletions([
      completionResponse(validEntities, null),
      // Uppercase enum member: parses, but fails the changelog kind enum.
      completionResponse(
        '{"version":"2.4.0","date":"2026-04-12","entries":[{"kind":"FIX","text":"x"}]}',
        null,
      ),
      completionResponse(validRecipe, null),
      // line as a string fails the nested integer rule.
      completionResponse(
        '{"code":"X","severity":"low","context":{"file":"a.ts","line":"3"}}',
        null,
      ),
      completionResponse(validContact, null),
    ]);
    const result = await runJsonOutput("http://127.0.0.1:1");
    expect(result.json_score).toBeCloseTo(0.6, 10);
    expect(result.prompts[1]?.valid).toBe(false);
    expect(result.prompts[1]?.parsed).not.toBeNull();
    expect(result.prompts[3]?.valid).toBe(false);
  });

  test("falls back to reasoning_content when content is empty or null", async () => {
    queueCompletions([
      completionResponse("", validEntities),
      completionResponse(null, validChangelog),
      completionResponse(null, validRecipe),
      completionResponse(null, validErrorReport),
      completionResponse(null, validContact),
    ]);
    const result = await runJsonOutput("http://127.0.0.1:1");
    expect(result.json_score).toBe(1);
    // text carries the chosen fallback, not the empty content.
    expect(result.prompts[0]?.text).toBe(validEntities);
    expect(result.prompts[1]?.text).toBe(validChangelog);
    expect(result.prompts[1]?.parsed).toEqual({
      version: "2.4.0",
      date: "2026-04-12",
      entries: [{ kind: "fix", text: "prevent crash" }],
    });
  });

  test("keeps unparseable answers in the result as invalid with zero score", async () => {
    queueCompletions([
      completionResponse("sorry, I cannot help", null),
      completionResponse(validChangelog, null),
      completionResponse(validRecipe, null),
      completionResponse(validErrorReport, null),
      completionResponse(validContact, null),
    ]);
    const result = await runJsonOutput("http://127.0.0.1:1");
    expect(result.json_score).toBeCloseTo(0.8, 10);
    expect(result.prompts[0]?.valid).toBe(false);
    expect(result.prompts[0]?.parsed).toBeNull();
  });
});

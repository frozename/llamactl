// Pins the memory-efficacy 4way-balanced workload: label set, emitted JSON schema and scoring.
import { describe, expect, test } from "bun:test";

import { memoryEfficacy4wayBalancedWorkload, memoryEfficacy4wayWorkload } from "../src/index.js";

const FOUR_WAY_LABELS = [
  "missed_registration",
  "recall_miss",
  "memory_ignored",
  "not_memory_related",
];

interface ChatRow {
  messages: { role: string; content: string }[];
}

interface ClassifierScore {
  metrics: { correct: number };
  prediction: string;
  gold: string;
}

interface ClassifierSchema {
  type: string;
  properties: Record<string, StringEnumProperty>;
  required: string[];
  additionalProperties: boolean;
}

interface StringEnumProperty {
  type?: string;
  enum?: string[];
}

function balancedRow(goldLabel: string): ChatRow {
  return {
    messages: [
      { role: "system", content: "You classify audit findings." },
      { role: "user", content: "Finding: recalled memory was disregarded." },
      {
        role: "assistant",
        content: JSON.stringify({ classification: goldLabel, reason: "gold reason" }),
      },
    ],
  };
}

function balancedScore(completion: string, goldLabel = "recall_miss"): ClassifierScore {
  const scored = memoryEfficacy4wayBalancedWorkload.scorer(balancedRow(goldLabel), completion);
  return scored as ClassifierScore;
}

function jsonSchemaOf(workload: typeof memoryEfficacy4wayBalancedWorkload): {
  name: string;
  schema: ClassifierSchema;
} {
  const format = workload.response_format;
  if (format?.type !== "json_schema") {
    throw new Error(`${workload.name}: expected a json_schema response_format`);
  }
  const schema = format.json_schema.schema as unknown as ClassifierSchema;
  return { name: format.json_schema.name, schema };
}

describe("memory-efficacy-4way-balanced — workload identity", () => {
  test("name, corpus and primary metric are pinned", () => {
    expect(memoryEfficacy4wayBalancedWorkload.name).toBe("memory-efficacy-4way-balanced");
    expect(memoryEfficacy4wayBalancedWorkload.corpus_path).toBe(
      "packages/train/corpora/memory-efficacy/4way-chat-balanced/test.jsonl",
    );
    expect(memoryEfficacy4wayBalancedWorkload.primary_metric_name).toBe("macro_f1");
  });

  test("balanced corpus is distinct from the fewshot 4way corpus", () => {
    expect(memoryEfficacy4wayBalancedWorkload.corpus_path).not.toBe(
      memoryEfficacy4wayWorkload.corpus_path,
    );
    expect(memoryEfficacy4wayBalancedWorkload.corpus_path).toContain("4way-chat-balanced");
  });
});

describe("memory-efficacy-4way-balanced — response_format schema", () => {
  test("response_format is a json_schema named after the dashed workload", () => {
    expect(memoryEfficacy4wayBalancedWorkload.response_format?.type).toBe("json_schema");
    expect(jsonSchemaOf(memoryEfficacy4wayBalancedWorkload).name).toBe(
      "memory_efficacy_4way_balanced",
    );
  });

  test("classification is a string enum carrying all four labels in set order", () => {
    const classification = jsonSchemaOf(memoryEfficacy4wayBalancedWorkload).schema.properties[
      "classification"
    ];
    expect(classification?.type).toBe("string");
    expect(classification?.enum).toEqual(FOUR_WAY_LABELS);
  });

  test("classification enum is complete, duplicate-free and has no extras", () => {
    const classification = jsonSchemaOf(memoryEfficacy4wayBalancedWorkload).schema.properties[
      "classification"
    ];
    expect(classification).toBeDefined();
    const values = classification?.enum ?? [];
    expect(values).toHaveLength(FOUR_WAY_LABELS.length);
    expect(new Set(values).size).toBe(values.length);
    expect([...values].sort()).toEqual([...FOUR_WAY_LABELS].sort());
    expect(values).toContain("memory_ignored");
  });

  test("reason is a required string and extra keys are refused", () => {
    const schema = jsonSchemaOf(memoryEfficacy4wayBalancedWorkload).schema;
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["classification", "reason"]);
    expect(schema.properties["reason"]?.type).toBe("string");
    expect(schema.additionalProperties).toBe(false);
  });
});

describe("memory-efficacy-4way-balanced — every pinned label scores as itself", () => {
  for (const label of FOUR_WAY_LABELS) {
    test(`${label} completion matches its own gold`, () => {
      const r = balancedScore(JSON.stringify({ classification: label, reason: "r" }), label);
      expect(r.prediction).toBe(label);
      expect(r.gold).toBe(label);
      expect(r.metrics.correct).toBe(1);
    });
  }

  test("memory_ignored is accepted, not degraded to parse_error", () => {
    const r = balancedScore(JSON.stringify({ classification: "memory_ignored", reason: "r" }));
    expect(r.prediction).toBe("memory_ignored");
    expect(r.gold).toBe("recall_miss");
    expect(r.metrics.correct).toBe(0);
  });
});

describe("memory-efficacy-4way-balanced — label gate and normalization", () => {
  test("label outside the four is a parse_error", () => {
    const r = balancedScore(JSON.stringify({ classification: "bogus", reason: "r" }));
    expect(r.prediction).toBe("parse_error");
  });

  test("integer label is a parse_error (non-string labels never reach the enum)", () => {
    const r = balancedScore(JSON.stringify({ classification: 0, reason: "r" }));
    expect(r.prediction).toBe("parse_error");
  });

  test("boolean label is a parse_error (non-string labels never reach the enum)", () => {
    const r = balancedScore(JSON.stringify({ classification: true, reason: "r" }));
    expect(r.prediction).toBe("parse_error");
  });

  test("array label is a parse_error even when its string form is a valid label", () => {
    const r = balancedScore(JSON.stringify({ classification: ["recall_miss"], reason: "r" }));
    expect(r.prediction).toBe("parse_error");
    expect(r.metrics.correct).toBe(0);
  });

  test("object without the classification key is a parse_error", () => {
    const r = balancedScore(JSON.stringify({ reason: "r" }));
    expect(r.prediction).toBe("parse_error");
  });

  test("prose with no JSON is a parse_error", () => {
    const r = balancedScore("I think the finding looks memory related.");
    expect(r.prediction).toBe("parse_error");
  });
});

describe("memory-efficacy-4way-balanced — envelope tolerance", () => {
  test("json-fenced completion parses", () => {
    const r = balancedScore(
      '```json\n{"classification":"memory_ignored","reason":"r"}\n```',
      "memory_ignored",
    );
    expect(r.prediction).toBe("memory_ignored");
    expect(r.metrics.correct).toBe(1);
  });

  test("prose after the closing fence does not leak into the parsed object", () => {
    const r = balancedScore(
      '```json\n{"classification":"memory_ignored","reason":"r"}\n```\nnote {x}',
      "memory_ignored",
    );
    expect(r.prediction).toBe("memory_ignored");
    expect(r.metrics.correct).toBe(1);
  });

  test("two fenced blocks parse only the first block", () => {
    const r = balancedScore(
      '```json\n{"classification":"memory_ignored","reason":"r"}\n```\n' +
        'Alternative:\n```json\n{"classification":"recall_miss","reason":"r"}\n```',
      "memory_ignored",
    );
    expect(r.prediction).toBe("memory_ignored");
    expect(r.metrics.correct).toBe(1);
  });

  test("JSON embedded in prose parses", () => {
    const r = balancedScore(
      'Verdict below.\n{"classification":"not_memory_related","reason":"r"}\nEnd of note.',
      "not_memory_related",
    );
    expect(r.prediction).toBe("not_memory_related");
    expect(r.metrics.correct).toBe(1);
  });

  test("a trailing brace swallows the greedy embedded-JSON fallback → parse_error", () => {
    const r = balancedScore(
      'Verdict below.\n{"classification":"memory_ignored","reason":"r"}\nnote {x}',
      "memory_ignored",
    );
    expect(r.prediction).toBe("parse_error");
    expect(r.metrics.correct).toBe(0);
  });
});

describe("memory-efficacy-4way-balanced — prompt_builder", () => {
  test("drops the trailing gold assistant message and keeps turn order", () => {
    const out = memoryEfficacy4wayBalancedWorkload.prompt_builder(balancedRow("recall_miss"));
    const messages = out.messages as { role: string; content: string }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.role).toBe("user");
    expect(messages[1]?.content).toContain("Finding:");
  });

  test("two-message corpus row yields only the user turn", () => {
    const row: ChatRow = {
      messages: [
        { role: "user", content: "Classify this finding." },
        {
          role: "assistant",
          content: JSON.stringify({ classification: "recall_miss", reason: "g" }),
        },
      ],
    };
    const messages = memoryEfficacy4wayBalancedWorkload.prompt_builder(row).messages as {
      role: string;
      content: string;
    }[];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
  });
});

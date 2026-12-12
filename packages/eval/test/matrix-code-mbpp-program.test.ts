import { describe, expect, test } from "bun:test";

import { RELIABILITY_GUARD } from "../src/matrix/workloads/code-exec.js";
import {
  buildMbppProgram,
  codeMbppWorkload,
  extractMbppCode,
} from "../src/matrix/workloads/code-mbpp.js";

const ROW = {
  task_id: 1,
  prompt: "Write a function add(a, b) that returns their sum.",
  code: "def add(a,b): return a+b",
  test_list: ["assert add(1, 2) == 3", "assert add(-1, 1) == 0"],
  test_imports: ["import math"],
};

const SOLUTION = "def add(a, b):\n    return a + b\n";

function userContent(row: unknown): string {
  const messages = codeMbppWorkload.prompt_builder(row).messages as {
    role: string;
    content: string;
  }[];
  return messages[1]?.content ?? "";
}

describe("code-mbpp workload static config", () => {
  // Mutation: rename primary_metric_name on the workload object.
  test("pins name, corpus_path, primary_metric_name, maxTokens, temperature", () => {
    expect(codeMbppWorkload.name).toBe("code-mbpp");
    expect(codeMbppWorkload.corpus_path).toBe("packages/eval/corpora/code-mbpp/v0/test.jsonl");
    expect(codeMbppWorkload.primary_metric_name).toBe("mean_pass_at_1");
    expect(codeMbppWorkload.maxTokens).toBe(1024);
    expect(codeMbppWorkload.temperature).toBe(0);
  });
});

describe("code-mbpp extractMbppCode fence branches", () => {
  // Mutation: delete the genericBlock branch.
  test("falls back to an untagged fenced block when no python fence exists", () => {
    const completion = `\`\`\`\n${SOLUTION}\`\`\``;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: delete the genericBlock branch.
  test("takes the last untagged block when several are present", () => {
    const completion =
      "```\ndef add(a, b):\n    return a - b\n```\nfixed version:\n```\ndef add(a, b):\n    return a + b\n```";
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: drop the `i` flag on the closed python fence regex.
  test("prefers a PYTHON-tagged block over a later untagged block", () => {
    const completion = `\`\`\`PYTHON\n${SOLUTION}\`\`\`\nnotes:\n\`\`\`\nnot python\n\`\`\``;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: drop the `i` flag on the closed python fence regex.
  test("matches the python tag case-insensitively and keeps the last tagged block", () => {
    const completion = `\`\`\`py\nplaceholder\n\`\`\`\n\`\`\`Python\n${SOLUTION}\`\`\``;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: make lastBlock return blocks[0].
  test("takes the last closed python block when several are present", () => {
    const completion = `\`\`\`python\ndef add(a, b):\n    return a - b\n\`\`\`\n\`\`\`python\n${SOLUTION}\`\`\``;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: delete the unclosedMatch branch.
  test("extracts an unterminated python block at the end of the completion", () => {
    const completion = `\`\`\`python\n${SOLUTION}`;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: delete the unclosedMatch branch.
  test("extracts an unterminated PYTHON block that trails prose", () => {
    const completion = `Here is the answer:\n\`\`\`PYTHON\n${SOLUTION}`;
    expect(extractMbppCode(completion)).toBe(SOLUTION);
  });

  // Mutation: drop the (?:python|py) tag from the unclosed-fence regex.
  test("returns the raw completion for an unterminated untagged fence", () => {
    const completion = `\`\`\`\n${SOLUTION}`;
    expect(extractMbppCode(completion)).toBe(completion);
  });

  // Mutation: loosen both ``` delimiters of the generic fence regex to a single backtick.
  test("returns the raw completion when only inline backticks are present", () => {
    const completion = "Call `add`\nas `add(1, 2)` to get 3.";
    expect(extractMbppCode(completion)).toBe(completion);
  });
});

describe("code-mbpp buildMbppProgram layout", () => {
  // Mutation: swap the testImports and candidate interpolations.
  test("emits guard, then imports, then candidate, then tests", () => {
    const program = buildMbppProgram(SOLUTION, ROW.test_imports, ROW.test_list);

    expect(program).toBe(
      `${RELIABILITY_GUARD}\nimport math\n${SOLUTION}\n\n${ROW.test_list.join("\n")}\n`,
    );
  });

  // Mutation: swap the testImports and candidate interpolations.
  test("keeps the candidate after its imports and before its assertions", () => {
    const program = buildMbppProgram(SOLUTION, ["import math", "import json"], ROW.test_list);

    expect(program.startsWith(RELIABILITY_GUARD)).toBe(true);
    expect(program.indexOf("import json")).toBeLessThan(program.indexOf("def add(a, b):"));
    expect(program.indexOf("def add(a, b):")).toBeLessThan(
      program.indexOf("assert add(1, 2) == 3"),
    );
    expect(program.indexOf("assert add(1, 2) == 3")).toBeLessThan(
      program.indexOf("assert add(-1, 1) == 0"),
    );
  });

  // Mutation: drop the testList interpolation.
  test("joins every assertion with newlines and a trailing newline", () => {
    const program = buildMbppProgram("pass", ROW.test_imports, ROW.test_list);
    expect(program.endsWith(`\n\nassert add(1, 2) == 3\nassert add(-1, 1) == 0\n`)).toBe(true);
  });
});

describe("code-mbpp prompt_builder", () => {
  test("sends a system message then a user message", () => {
    const messages = codeMbppWorkload.prompt_builder(ROW).messages as {
      role: string;
      content: string;
    }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.role).toBe("user");
  });

  test("asks the system prompt for one python fenced solution", () => {
    const messages = codeMbppWorkload.prompt_builder(ROW).messages as {
      role: string;
      content: string;
    }[];
    expect(messages[0]?.content).toContain("```python");
  });

  // Mutation: append `\n${r.code}` to the user content.
  test("user content is the prompt plus the test list, verbatim", () => {
    expect(userContent(ROW)).toBe(
      "Write a function add(a, b) that returns their sum.\n\nYour solution must pass these tests:\nassert add(1, 2) == 3\nassert add(-1, 1) == 0",
    );
  });

  // Mutation: append `\n${r.code}` to the user content.
  test("never leaks the reference solution into the prompt", () => {
    const content = userContent(ROW);
    expect(content.includes(ROW.code)).toBe(false);
    expect(content.includes("test_imports")).toBe(false);
  });
});

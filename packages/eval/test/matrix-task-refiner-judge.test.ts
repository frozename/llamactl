import { afterEach, describe, expect, test } from "bun:test";

import { taskRefinerRubricWorkload } from "../src/index.js";

type ScoreResult = Awaited<ReturnType<typeof taskRefinerRubricWorkload.scorer>>;

interface ChatMessage {
  role: string;
  content: string;
}

interface JudgeRequestBody {
  model: string;
  max_tokens: number;
  temperature: number;
  messages: ChatMessage[];
}

interface RecordedCall {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string;
}

const recorded: RecordedCall[] = [];
let savedFetch: typeof fetch | undefined;

function stubFetch(handler: (url: string, init: RequestInit | undefined) => unknown): void {
  savedFetch ??= globalThis.fetch;
  recorded.length = 0;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    recorded.push({
      url,
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return Promise.resolve(handler(url, init));
  }) as unknown as typeof fetch;
}

function judgeResponse(content: string, init?: ResponseInit): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    ...init,
    headers: { "Content-Type": "application/json" },
  });
}

async function scoreJudgeContent(content: string): Promise<ScoreResult> {
  stubFetch(() => judgeResponse(content));
  return await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
}

function expectRefusalShape(result: ScoreResult): void {
  expect(result.metrics).toEqual({
    intent_preservation: 0,
    contract_clarity: 0,
    noise_removal: 0,
    composite: 0,
    parse_error: 1,
  });
  expect(result.gold).toBe("judged");
}

function expectRefusal(result: ScoreResult, prediction: string): void {
  expectRefusalShape(result);
  expect(result.prediction).toBe(prediction);
}

afterEach(() => {
  if (savedFetch !== undefined) {
    globalThis.fetch = savedFetch;
    savedFetch = undefined;
  }
  recorded.length = 0;
});

describe("task-refiner-rubric judge request", () => {
  test("sends one OpenAI chat request built from the draft and the candidate", async () => {
    stubFetch(() =>
      judgeResponse('{"intent_preservation":3,"contract_clarity":3,"noise_removal":3}'),
    );

    await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");

    expect(recorded.length).toBe(1);
    const call = recorded[0];
    expect(call?.url).toBe("http://127.0.0.1:8094/v1/chat/completions");

    const judge = taskRefinerRubricWorkload.judge_model;
    if (!judge) throw new Error("task-refiner-rubric must declare a judge_model");
    expect(call?.url).toBe(`http://${judge.host}:${String(judge.port)}/v1/chat/completions`);

    expect(call?.method).toBe("POST");
    expect(call?.headers.get("Content-Type")).toBe("application/json");

    const body = JSON.parse(call?.body ?? "") as JudgeRequestBody;
    expect(body.model).toBe("local");
    expect(body.max_tokens).toBe(300);
    expect(body.temperature).toBe(0);

    expect(body.messages.length).toBe(2);
    const [system, user] = body.messages;
    expect(system?.role).toBe("system");
    expect(system?.content).toContain("strict rubric judge");
    expect(system?.content).toContain("Reply with JSON only");
    expect(user).toEqual({
      role: "user",
      content: "ORIGINAL:\nDRAFT\n\nCANDIDATE:\nCANDIDATE TEXT",
    });
  });
});

describe("task-refiner-rubric prompt_builder", () => {
  test("builds the refiner system prompt plus the raw draft", () => {
    const prompt = taskRefinerRubricWorkload.prompt_builder({ input: "DRAFT" });
    const messages = prompt.messages as ChatMessage[];
    expect(messages.length).toBe(2);
    const [system, user] = messages;
    expect(system?.role).toBe("system");
    expect(system?.content.startsWith("You receive a draft DISPATCH PROMPT")).toBe(true);
    expect(system?.content).toContain("Return ONLY the reshaped prompt.");
    expect(user).toEqual({ role: "user", content: "DRAFT" });
  });
});

describe("task-refiner-rubric score bounds", () => {
  test("top of the rubric scores composite 1 with no parse_error key", async () => {
    const result = await scoreJudgeContent(
      '{"intent_preservation":3,"contract_clarity":3,"noise_removal":3}',
    );
    expect(result.metrics).toEqual({
      intent_preservation: 3,
      contract_clarity: 3,
      noise_removal: 3,
      composite: 1,
    });
    expect("parse_error" in result.metrics).toBe(false);
    expect(result.prediction).toBe("judged");
    expect(result.gold).toBe("judged");
  });

  test("bottom of the rubric scores composite 0 with no parse_error key", async () => {
    const result = await scoreJudgeContent(
      '{"intent_preservation":0,"contract_clarity":0,"noise_removal":0}',
    );
    expect(result.metrics).toEqual({
      intent_preservation: 0,
      contract_clarity: 0,
      noise_removal: 0,
      composite: 0,
    });
    expect("parse_error" in result.metrics).toBe(false);
    expect(result.prediction).toBe("judged");
    expect(result.gold).toBe("judged");
  });
});

describe("task-refiner-rubric judge refusals", () => {
  test("a 5xx from the judge reports judge_http_<status>", async () => {
    stubFetch(() => new Response("upstream gone", { status: 503 }));
    const result = await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
    expectRefusal(result, "judge_http_503");
    expect(recorded.length).toBe(1);
  });

  test("a transport failure reports the fetch error message", async () => {
    stubFetch(() => Promise.reject(new Error("connect ECONNREFUSED")));
    const result = await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
    expectRefusal(result, "judge_fetch_connect ECONNREFUSED");
  });

  test("a non-Error rejection reports judge_fetch_unknown", async () => {
    // A non-Error rejection is one of the cases under test: the scorer must
    // fall back to judge_fetch_unknown rather than crash.
    const reason: unknown = "boom";
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is one of the cases under test.
    stubFetch(() => Promise.reject(reason));
    const result = await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
    expectRefusal(result, "judge_fetch_unknown");
  });

  test("a 200 whose body is not JSON reports a fetch failure", async () => {
    stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    const result = await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
    expectRefusalShape(result);
    expect(result.prediction.startsWith("judge_fetch_")).toBe(true);
  });

  test("a verdict envelope with no choices reports judge_parse_error", async () => {
    stubFetch(() => new Response("{}", { headers: { "Content-Type": "application/json" } }));
    const result = await taskRefinerRubricWorkload.scorer({ input: "DRAFT" }, "CANDIDATE TEXT");
    expectRefusal(result, "judge_parse_error");
  });

  const rejectedVerdicts: { title: string; content: string }[] = [
    {
      title: "a score above the 0-3 range",
      content: '{"intent_preservation":4,"contract_clarity":2,"noise_removal":1}',
    },
    {
      title: "a score below the 0-3 range",
      content: '{"intent_preservation":-1,"contract_clarity":2,"noise_removal":1}',
    },
    {
      title: "a score given as the string 3",
      content: '{"intent_preservation":"3","contract_clarity":2,"noise_removal":1}',
    },
    {
      title: "a verdict missing noise_removal",
      content: '{"intent_preservation":2,"contract_clarity":2}',
    },
    { title: "judge content with no braces", content: "no verdict" },
    { title: "judge content that is not valid JSON", content: "{intent_preservation: 3}" },
  ];

  for (const { title, content } of rejectedVerdicts) {
    test(`rejects ${title}`, async () => {
      const result = await scoreJudgeContent(content);
      expectRefusal(result, "judge_parse_error");
    });
  }
});

describe("task-refiner-rubric verdict extraction", () => {
  test("reads only the @@metadata payload and ignores text around it", async () => {
    const result = await scoreJudgeContent(
      'preamble {"intent_preservation":0} @@metadata\n' +
        '{"intent_preservation":2,"contract_clarity":1,"noise_removal":3}\n' +
        '@@end trailing {"noise_removal":9}',
    );
    expect(result.metrics["intent_preservation"]).toBe(2);
    expect(result.metrics["contract_clarity"]).toBe(1);
    expect(result.metrics["noise_removal"]).toBe(3);
    expect(result.metrics["composite"]).toBeCloseTo(6 / 9, 5);
    expect("parse_error" in result.metrics).toBe(false);
    expect(result.prediction).toBe("judged");
  });

  test("parses a verdict whose code fence was never closed", async () => {
    const result = await scoreJudgeContent(
      '```json\n{"intent_preservation":1,"contract_clarity":2,"noise_removal":0}',
    );
    expect(result.metrics["intent_preservation"]).toBe(1);
    expect(result.metrics["contract_clarity"]).toBe(2);
    expect(result.metrics["noise_removal"]).toBe(0);
    expect(result.metrics["composite"]).toBeCloseTo(3 / 9, 5);
    expect(result.prediction).toBe("judged");
  });

  test("parses a fenced verdict with no json tag", async () => {
    const result = await scoreJudgeContent(
      '```\n{"intent_preservation":2,"contract_clarity":2,"noise_removal":2}\n```',
    );
    expect(result.metrics).toEqual({
      intent_preservation: 2,
      contract_clarity: 2,
      noise_removal: 2,
      composite: 6 / 9,
    });
    expect(result.prediction).toBe("judged");
  });
});

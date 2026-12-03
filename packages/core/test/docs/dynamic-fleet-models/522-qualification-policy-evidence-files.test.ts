// Part of #522: qualification policy and evidence file shapes

import { expect, test } from "bun:test";
import { join } from "node:path";

import type {
  PromotionEvidence,
  PromotionPolicyInput,
  PromotionThresholds,
} from "../../../src/qualification/promotion.js";

import { applyQualification, evaluateQualification } from "../../../src/qualification/demotion.js";
import {
  parsePromotionEvidence,
  PROMOTION_METRICS,
  PromotionEvidenceSchema,
  PromotionPolicySchema,
  proposePromotion,
} from "../../../src/qualification/promotion.js";
import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Policy and evidence files/);
const S = flat(RAW ?? "");
const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/qualification.ts"));
const promotion = readOrEmpty(join(REPO, "packages/core/src/qualification/promotion.ts"));

const PINNED = [
  "packages/cli/src/commands/qualification.ts",
  "packages/core/src/qualification/demotion.ts",
  "packages/core/src/qualification/promotion.ts",
  "packages/core/src/qualification/stages.ts",
] as const;

type PolicyParseResult = ReturnType<typeof PromotionPolicySchema.safeParse>;
type PromotionDecision = ReturnType<typeof proposePromotion>;
type QualificationDecision = ReturnType<typeof evaluateQualification>;
type ApplyStatus = ReturnType<typeof applyQualification>["status"];
type PromotionMetric = (typeof PROMOTION_METRICS)[number];

const THRESHOLD_KEY_BY_METRIC = {
  firstAttemptSuccess: "minFirstAttemptSuccess",
  repairSuccess: "minRepairSuccess",
  toolCallCorrectness: "minToolCallCorrectness",
  structuredOutputValidity: "minStructuredOutputValidity",
  regression: "maxRegression",
  improvement: "minImprovement",
  memoryStability: "minMemoryStability",
  runtimeReliability: "minRuntimeReliability",
} as const satisfies Record<PromotionMetric, keyof PromotionThresholds>;

function jsonBlocks(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  const blocks: string[] = [];
  let open = false;
  let current: string[] = [];
  for (const line of raw.split("\n")) {
    if (!open && line.trim() === "```json") {
      open = true;
      current = [];
    } else if (open && line.trim() === "```") {
      blocks.push(current.join("\n"));
      open = false;
    } else if (open) {
      current.push(line);
    }
  }
  return blocks;
}

function parsedBlock(i: number): unknown {
  const body = jsonBlocks(RAW)[i];
  if (body === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed;
  } catch {
    return undefined;
  }
}

function examplePolicy(): PromotionPolicyInput | undefined {
  const parsed = PromotionPolicySchema.safeParse(parsedBlock(0));
  return parsed.success ? parsed.data : undefined;
}

function exampleEvidenceRaw(): unknown {
  const raw = parsedBlock(1);
  return PromotionEvidenceSchema.safeParse(raw).success ? raw : undefined;
}

function exampleEvidence(): PromotionEvidence | undefined {
  const raw = exampleEvidenceRaw();
  return raw === undefined ? undefined : parsePromotionEvidence(raw);
}

function propose(
  declared: Parameters<typeof proposePromotion>[0]["declared"],
  evidence: PromotionEvidence | undefined,
  policy: PromotionPolicyInput | undefined,
): PromotionDecision | undefined {
  if (evidence === undefined || policy === undefined) {
    return undefined;
  }
  return proposePromotion({ rel: "example", declared, evidence, policy });
}

function expectNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

function expectMetricsDefined(evidence: PromotionEvidence | undefined): void {
  for (const metric of PROMOTION_METRICS) {
    expect(evidence?.[metric], metric).toBeDefined();
  }
}

function evaluateExample(
  policy: PromotionPolicyInput | undefined,
  evidence: PromotionEvidence | undefined,
): QualificationDecision | undefined {
  if (policy === undefined || evidence === undefined) {
    return undefined;
  }
  return evaluateQualification({ rel: "example", declared: "experimental", evidence, policy });
}

function promotionProposal(
  decision: QualificationDecision | undefined,
): Extract<QualificationDecision, { kind: "proposal" }>["proposal"] | undefined {
  return decision?.kind === "proposal" ? decision.proposal : undefined;
}

function applyStatus(
  decision: QualificationDecision | undefined,
  policy: PromotionPolicyInput | undefined,
): ApplyStatus | undefined {
  if (decision === undefined || policy === undefined) {
    return undefined;
  }
  return applyQualification(decision, { policy }).status;
}

function misspelledPolicyParse(
  set: PromotionThresholds | undefined,
): PolicyParseResult | undefined {
  if (set === undefined) {
    return undefined;
  }
  return PromotionPolicySchema.safeParse({ thresholds: { Candidate: set } });
}

function parsedPolicy(result: PolicyParseResult | undefined): PromotionPolicyInput | undefined {
  if (result?.success !== true) {
    return undefined;
  }
  return result.data;
}

function hasMisspelledCandidate(result: PolicyParseResult | undefined): boolean | undefined {
  if (result?.success !== true) {
    return undefined;
  }
  return "Candidate" in result.data.thresholds;
}

function withoutRegression(evidence: PromotionEvidence | undefined): PromotionEvidence | undefined {
  if (evidence === undefined) {
    return undefined;
  }
  const copy = { ...evidence };
  delete copy.regression;
  return copy;
}

function refusalReason(
  decision: PromotionDecision | undefined,
): Extract<PromotionDecision, { kind: "none" }>["reason"] | undefined {
  return decision?.kind === "none" ? decision.reason : undefined;
}

function evidenceRawWithExtra(): unknown {
  const raw = exampleEvidenceRaw();
  if (typeof raw !== "object" || raw === null) {
    return { extra: 1 };
  }
  return { ...raw, extra: 1 };
}

function boundaryEvidence(set: PromotionThresholds | undefined): PromotionEvidence | undefined {
  if (set === undefined) {
    return undefined;
  }
  const evidence: PromotionEvidence = { evaluatedTasks: set.minEvaluatedTasks };
  for (const metric of PROMOTION_METRICS) {
    evidence[metric] = set[THRESHOLD_KEY_BY_METRIC[metric]];
  }
  return evidence;
}

function citedPaths(): string[] {
  return [...(RAW ?? "").matchAll(/`(packages\/[^`\s]+\.ts)`/g)].map((match) => match[1] ?? "");
}

function expectCitedPathsPinned(paths: readonly string[]): void {
  for (const path of paths) {
    expect(
      PINNED.some((pinned) => pinned === path),
      path,
    ).toBe(true);
  }
}

function expectPinnedPathsExist(): void {
  for (const path of PINNED) {
    expect(existsSync(join(REPO, path)), path).toBe(true);
  }
}

// Kills: dropping a policy key, stage rung, schema name, or invalid-file refusal from the section.
test("policy file shape is documented", () => {
  expect(RAW, "missing section").toBeDefined();
  expectNeedles([
    "`thresholds`",
    "`autoApply`",
    "`demotion`",
    "`candidate`",
    "`validated`",
    "`production`",
    "`nextStage`",
    "`no-thresholds`",
    "`PromotionPolicySchema`",
    "`PromotionThresholdsSchema`",
    "`invalid policy file '<path>': <issues>`",
  ]);
});

// Kills: dropping an evidence key, metric, schema name, command reference, or invalid-file refusal.
test("evidence file shape is documented", () => {
  expect(RAW, "missing section").toBeDefined();
  expectNeedles([
    "`evaluatedTasks`",
    "`evidenceRef`",
    "`insufficient-evidence`",
    "`PromotionEvidenceSchema`",
    "`llamactl qualification evidence`",
    "`invalid evidence file '<path>': <issues>`",
    ...PROMOTION_METRICS.map((metric) => `\`${metric}\``),
  ]);
});

// Kills: the worked example failing schema validation, missing a metric, or proposing the wrong rung.
test("worked policy and evidence example proposes candidate", () => {
  expect(RAW, "missing section").toBeDefined();
  expect(examplePolicy()).toBeDefined();
  expect(exampleEvidence()).toBeDefined();
  expect(examplePolicy()?.thresholds.candidate).toBeDefined();
  expectMetricsDefined(exampleEvidence());

  const policy = examplePolicy();
  const evidence = exampleEvidence();
  const decision = evaluateExample(policy, evidence);
  const proposal = promotionProposal(decision);
  expect(decision?.kind).toBe("proposal");
  expect(proposal?.from).toBe("experimental");
  expect(proposal?.to).toBe("candidate");
  expect(applyStatus(decision, policy)).toBe("proposed");
  expectNeedles([
    "proposal <rel> experimental -> candidate",
    "apply: proposed (nothing written; autoApply has no writer here)",
  ]);
});

// Kills: the loose nested rung object becoming strict, or the strict top level accepting typos.
test("misspelled candidate rung is stripped and documented", () => {
  expect(RAW, "missing section").toBeDefined();
  expectNeedles(["`Candidate`"]);

  const set = examplePolicy()?.thresholds.candidate;
  const parsed = misspelledPolicyParse(set);
  expect(parsed?.success).toBe(true);
  expect(hasMisspelledCandidate(parsed)).toBe(false);
  expect(propose("experimental", exampleEvidence(), parsedPolicy(parsed))).toEqual({
    kind: "none",
    reason: "no-thresholds",
  });
  expect(PromotionPolicySchema.safeParse({ thresholds: {}, autoapply: true }).success).toBe(false);
  expect(PromotionPolicySchema.safeParse({}).success).toBe(false);
});

// Kills: incomplete evidence becoming sufficient, or evidence files accepting unknown keys.
test("evidence completeness and strictness are pinned", () => {
  expect(RAW, "missing section").toBeDefined();
  expect(exampleEvidenceRaw()).toBeDefined();
  expect(
    refusalReason(propose("experimental", withoutRegression(exampleEvidence()), examplePolicy())),
  ).toBe("insufficient-evidence");
  expect(PromotionEvidenceSchema.safeParse(evidenceRawWithExtra()).success).toBe(false);
  expectNeedles(["`--baseline-run-id`"]);
});

// Kills: an inclusive threshold comparison becoming strict, especially regression at its maximum.
test("threshold boundaries are inclusive", () => {
  expect(RAW, "missing section").toBeDefined();
  expect(
    propose(
      "experimental",
      boundaryEvidence(examplePolicy()?.thresholds.candidate),
      examplePolicy(),
    )?.kind,
  ).toBe("proposal");
  expectNeedles(["`maxRegression`", "exactly on"]);
});

// Kills: the CLI validation wording, evidence JSON output, or core policy lookup drifting from the docs.
test("CLI wiring matches the documented file contract", () => {
  expect(RAW, "missing section").toBeDefined();

  const parseBody = enclosingBody(cli, "function parseProposeFile<T>(");
  expect(parseBody.length).toBeGreaterThan(0);
  expect(parseBody).toContain("invalid ${label} file '${path}': ");
  expect(enclosingBody(cli, "function evidenceCommand(")).toContain(
    "JSON.stringify(result.evidence, null, 2)",
  );
  expect(promotion).toContain("policy.thresholds[to]");
  expect(promotion).toContain("export const PromotionPolicySchema");
});

// Kills: a cited source path being renamed, dropped, or expanded beyond the pinned qualification files.
test("cited source paths are pinned and exist", () => {
  expect(RAW, "missing section").toBeDefined();

  const cited = citedPaths();
  expect(cited.length).toBeGreaterThan(0);
  expectCitedPathsPinned(cited);
  expectPinnedPathsExist();
});

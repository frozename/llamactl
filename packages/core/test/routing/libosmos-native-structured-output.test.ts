/** #557 — llama-server-native constrained decoding (top-level grammar / json_schema) needs structured output, so the libosmos arm is rejected. */
import { describe, expect, test } from "bun:test";

import {
  checkRouteCapabilities,
  deriveRequestFeatures,
  filterCandidatesByCapabilities,
  LEGACY_PROXY_CAPABILITIES,
  LIBOSMOS_PROXY_CAPABILITIES,
  type RequiredFeatures,
} from "../../src/routing/capabilities.js";

const base = {
  messages: [{ role: "user", content: "hi" }],
};

function features(body: Record<string, unknown>): RequiredFeatures {
  return deriveRequestFeatures({
    operation: "generate",
    ingressProtocol: "openai-chat",
    stream: false,
    nativeBody: body,
  });
}

describe("libosmos native structured output", () => {
  test("S1: top-level grammar requires structured output and rejects libosmos", () => {
    const body = { ...base, grammar: 'root ::= "yes" | "no"' };

    expect(features(body).structuredOutput).toBe(true);
    expect(checkRouteCapabilities(features(body), LIBOSMOS_PROXY_CAPABILITIES)).toEqual({
      reason: "unsupported-structured-output",
    });
  });

  test("S2: top-level json_schema requires structured output and rejects libosmos", () => {
    const body = {
      ...base,
      json_schema: { type: "object", properties: { a: { type: "string" } } },
    };

    expect(features(body).structuredOutput).toBe(true);
    expect(checkRouteCapabilities(features(body), LIBOSMOS_PROXY_CAPABILITIES)).toEqual({
      reason: "unsupported-structured-output",
    });
  });

  test("S3: an empty json_schema means any JSON and requires structured output", () => {
    const body = { ...base, json_schema: {} };

    expect(features(body).structuredOutput).toBe(true);
  });

  test("S4: grammar falls through from libosmos to the legacy llamacpp arm", () => {
    const candidates = [
      { id: "libosmos", caps: LIBOSMOS_PROXY_CAPABILITIES },
      { id: "llamacpp", caps: LEGACY_PROXY_CAPABILITIES },
    ] as const;

    const { eligible, rejected } = filterCandidatesByCapabilities(
      features({ ...base, grammar: 'root ::= "x"' }),
      candidates,
      (candidate) => candidate.caps,
    );

    expect(eligible.map((candidate) => candidate.id)).toEqual(["llamacpp"]);
    expect(rejected).toEqual([
      {
        candidate: candidates[0],
        rejection: { reason: "unsupported-structured-output" },
      },
    ]);
  });

  test("G1: blank grammar strings do not require structured output", () => {
    for (const grammar of ["", "  \n "]) {
      expect(features({ ...base, grammar }).structuredOutput).toBe(false);
    }
  });

  test("G2: null json_schema does not require structured output", () => {
    expect(features({ ...base, json_schema: null }).structuredOutput).toBe(false);
  });

  test("G3: non-string grammar values do not require structured output", () => {
    for (const grammar of [42, { a: 1 }]) {
      expect(features({ ...base, grammar }).structuredOutput).toBe(false);
    }
  });

  test("G4: a plain chat body does not require structured output and admits libosmos", () => {
    const body = { ...base };

    expect(features(body).structuredOutput).toBe(false);
    expect(checkRouteCapabilities(features(body), LIBOSMOS_PROXY_CAPABILITIES)).toBeNull();
  });

  test("G5: the legacy proxy capability surface keeps serving grammar requests", () => {
    const body = { ...base, grammar: 'root ::= "yes" | "no"' };

    expect(checkRouteCapabilities(features(body), LEGACY_PROXY_CAPABILITIES)).toBeNull();
  });

  test("G6: response_format text does not require structured output", () => {
    const body = { ...base, response_format: { type: "text" } };

    expect(features(body).structuredOutput).toBe(false);
  });
});

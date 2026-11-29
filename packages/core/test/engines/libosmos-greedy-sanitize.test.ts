// #557 batch 93: these cases pin sanitizeLibosmosGreedyBody to osmos-api
// 934b51b9 tools/api/request.c acceptance:
// - temperature/top_p: absent or null is greedy, and a non-number is refused.
// - stop: absent, null or [] is accepted.
// - n: refused only as a JSON integer other than 1.

import { expect, test } from "bun:test";

import { sanitizeLibosmosGreedyBody } from "../../src/engines/libosmos.js";

test("R1: null temperature, top_p and n are greedy and stay unchanged", () => {
  const body: Record<string, unknown> = {
    model: "m",
    messages: [],
    temperature: null,
    top_p: null,
    n: null,
  };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({
    model: "m",
    messages: [],
    temperature: null,
    top_p: null,
    n: null,
  });
});

test("R2: null stop is accepted and stays unchanged", () => {
  const body: Record<string, unknown> = { model: "m", messages: [], stop: null };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ model: "m", messages: [], stop: null });
});

test("R3: an empty stop list is accepted and stays unchanged", () => {
  const body: Record<string, unknown> = { model: "m", messages: [], stop: [] };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ model: "m", messages: [], stop: [] });
});

test("R4: only the non-greedy numeric top_p is rewritten around accepted nulls and empty stop", () => {
  const body: Record<string, unknown> = { temperature: null, top_p: 0.9, stop: [], n: null };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["top_p"]);
  expect(body).toStrictEqual({ temperature: null, top_p: 1, stop: [], n: null });
});

test("R5: string n is accepted unchanged", () => {
  const body: Record<string, unknown> = { n: "2" };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ n: "2" });
});

test("R5: boolean n is accepted unchanged", () => {
  const body: Record<string, unknown> = { n: true };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ n: true });
});

test("R5: non-integer numeric n is accepted unchanged", () => {
  const body: Record<string, unknown> = { n: 1.5 };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ n: 1.5 });
});

test("G1: every refused non-greedy field rewrites in field order", () => {
  const body: Record<string, unknown> = { temperature: 0.7, top_p: 0.9, stop: ["\n"], n: 2 };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["temperature", "top_p", "stop", "n"]);
  expect(body).toStrictEqual({ temperature: 0, top_p: 1, n: 1 });
});

test("G2: a stop string is refused and deleted", () => {
  const body: Record<string, unknown> = { stop: "END" };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["stop"]);
  expect(body).toStrictEqual({});
});

test("G2: a non-empty stop list is refused and deleted", () => {
  const body: Record<string, unknown> = { stop: [""] };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["stop"]);
  expect(body).toStrictEqual({});
});

test("G3: non-numeric temperature is refused and rewritten", () => {
  const body: Record<string, unknown> = { temperature: "0" };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["temperature"]);
  expect(body).toStrictEqual({ temperature: 0 });
});

test("G3: non-numeric top_p is refused and rewritten", () => {
  const body: Record<string, unknown> = { top_p: true };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["top_p"]);
  expect(body).toStrictEqual({ top_p: 1 });
});

test("G4: zero n is refused and rewritten", () => {
  const body: Record<string, unknown> = { n: 0 };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["n"]);
  expect(body).toStrictEqual({ n: 1 });
});

test("G4: negative integer n is refused and rewritten", () => {
  const body: Record<string, unknown> = { n: -3 };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual(["n"]);
  expect(body).toStrictEqual({ n: 1 });
});

test("G4: explicitly greedy numeric sampling fields stay unchanged", () => {
  const body: Record<string, unknown> = { temperature: 0, top_p: 1, n: 1 };

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({ temperature: 0, top_p: 1, n: 1 });
});

test("G5: an empty body has no rewrites and gains no keys", () => {
  const body: Record<string, unknown> = {};

  expect(sanitizeLibosmosGreedyBody(body)).toEqual([]);
  expect(body).toStrictEqual({});
});

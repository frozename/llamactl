// packages/app/test/console/dashboard-visuals.test.ts
// Issue #335 batch 92 — pins the two presentational visuals the observability
// dashboard renders per workload. SlotActivity: one row per engine slot with
// the busy/idle/unknown state, the generated-token caption only when the
// engine reported it, and a context meter whose fill is clamped into
// [0, context] where the slot's own context wins over the engine capacity and
// which disappears entirely when the context or the past-token count is
// unknown. RequestChart: newest-first samples plotted oldest-first, samples
// that are null, non-finite or negative downgraded to an empty "Unavailable"
// bin, the axis rounded up to the next multiple of ten with a floor of one,
// and the reported/total summary carried by the accessible labels.
// renderToStaticMarkup over pure props: no DOM shim, no timers, no network.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { RequestChart, SlotActivity } from "../../src/console/views/dashboard-visuals";

interface SlotRow {
  id: number | null;
  processing: boolean | null;
  nPast: number | null;
  nDecoded: number | null;
  context?: number;
}

function slot(input: {
  id?: number | null;
  processing?: boolean | null;
  nPast?: number | null;
  nDecoded?: number | null;
  context?: number;
}): SlotRow {
  return {
    id: input.id ?? null,
    processing: input.processing ?? null,
    nPast: input.nPast ?? null,
    nDecoded: input.nDecoded ?? null,
    // exactOptionalPropertyTypes: an absent context must stay absent, the
    // engine-capacity fallback is what the absent case pins.
    ...(input.context !== undefined ? { context: input.context } : {}),
  };
}

function slotsMarkup(slots: SlotRow[] | null | undefined): string {
  return renderToStaticMarkup(
    createElement(SlotActivity, { slots, capacity: { slots: 2, context: null } }),
  );
}

function chartMarkup(newestFirst: (number | null)[]): string {
  return renderToStaticMarkup(
    createElement(RequestChart, { title: "Requests", unit: "tok/s", newestFirst }),
  );
}

/** Opening tags of every element with the given name, in document order. */
function openingTags(markup: string, name: string): string[] {
  const needle = `<${name} `;
  const tags: string[] = [];
  let at = markup.indexOf(needle);
  while (at !== -1) {
    const end = markup.indexOf(">", at);
    if (end === -1) {
      break;
    }
    tags.push(markup.slice(at, end + 1));
    at = markup.indexOf(needle, at + needle.length);
  }
  return tags;
}

/** One segment per element opened by `marker`, in document order. */
function sections(markup: string, marker: string): string[] {
  return markup.split(marker).slice(1);
}

interface SlotView {
  state: string | undefined;
  body: string;
}

/** The marker tag's own attributes are still on the head of its segment. */
function slotViews(markup: string): SlotView[] {
  return sections(markup, '<div class="dashboard-slot"').map((segment) => {
    const headEnd = segment.indexOf(">");
    return {
      state: attr(headEnd === -1 ? "" : segment.slice(0, headEnd + 1), "data-state"),
      body: headEnd === -1 ? segment : segment.slice(headEnd + 1),
    };
  });
}

/** An attribute value out of one opening tag; undefined when it is absent. */
function attr(tag: string, name: string): string | undefined {
  const needle = ` ${name}="`;
  const start = tag.indexOf(needle);
  if (start === -1) {
    return undefined;
  }
  const valueStart = start + needle.length;
  const end = tag.indexOf('"', valueStart);
  return end === -1 ? undefined : tag.slice(valueStart, end);
}

/** Rendered text with tags collapsed to "|" so sibling runs never merge. */
function visibleText(markup: string): string {
  return markup.replaceAll("<!-- -->", "").replaceAll(/<[^>]*>/g, "|");
}

interface BarFacts {
  missing: string | undefined;
  height: string | undefined;
  title: string | undefined;
}

function barFacts(markup: string): BarFacts[] {
  return sections(markup, '<div class="dashboard-chart-bin">').map((bin) => {
    const bar = openingTags(bin, "div").find(
      (tag) => (attr(tag, "class") ?? "") === "dashboard-chart-bar",
    );
    return {
      missing: bar === undefined ? undefined : attr(bar, "data-missing"),
      height: bar === undefined ? undefined : attr(bar, "style"),
      title: bar === undefined ? undefined : attr(bar, "title"),
    };
  });
}

function axisLabels(markup: string): string[] {
  const axis =
    (sections(markup, '<div class="dashboard-chart-axis"')[0] ?? "").split("</div>")[0] ?? "";
  return sections(axis, "<span>").map((span) => span.split("<")[0] ?? "");
}

describe("SlotActivity (#335 batch 92)", () => {
  test("renders nothing when the engine reported no slots at all", () => {
    expect(slotsMarkup(null)).toBe("");
    expect(slotsMarkup(undefined)).toBe("");
    expect(slotsMarkup([])).toBe("");
  });

  test("renders one row per slot and maps processing to busy, idle or unknown", () => {
    const markup = slotsMarkup([
      slot({ id: 0, processing: true, nPast: 120 }),
      slot({ id: 1, processing: false, nPast: 120 }),
      slot({ id: 2, processing: null, nPast: 120 }),
    ]);

    expect(attr(openingTags(markup, "div")[0] ?? "", "aria-label")).toBe("Engine slots");
    const rows = slotViews(markup);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.state)).toEqual(["Busy", "Idle", "Unknown"]);
  });

  test("a slot with no id is labelled with an em dash, not a zero", () => {
    const markup = slotsMarkup([slot({ id: 0, processing: true }), slot({ processing: true })]);
    const text = visibleText(markup);
    expect(text).toContain("Slot 0");
    expect(text).toContain("Slot —");
    expect(text).not.toContain("Slot null");
  });

  test("the caption carries the generated count only when the engine reported it", () => {
    const markup = slotsMarkup([
      slot({ id: 0, processing: true, nDecoded: 42 }),
      slot({ id: 1, processing: false, nDecoded: null }),
    ]);
    const rows = slotViews(markup);
    expect(visibleText(rows[0]?.body ?? "")).toContain("Busy · 42 generated");
    const idle = visibleText(rows[1]?.body ?? "");
    expect(idle).toContain("|Idle|");
    expect(idle).not.toContain("generated");
  });

  test("the meter fill is clamped into the slot context", () => {
    const markup = slotsMarkup([
      slot({ id: 0, nPast: 256, nDecoded: null, context: 512 }),
      slot({ id: 1, nPast: 900, nDecoded: null, context: 512 }),
      slot({ id: 2, nPast: -40, nDecoded: null, context: 512 }),
    ]);
    const meters = openingTags(markup, "meter");
    expect(meters).toHaveLength(3);
    expect(meters.map((meter) => attr(meter, "value"))).toEqual(["256", "512", "0"]);
    expect(meters.map((meter) => attr(meter, "max"))).toEqual(["512", "512", "512"]);
    expect(meters.map((meter) => attr(meter, "title"))).toEqual([
      "256 / 512 tokens",
      "512 / 512 tokens",
      "0 / 512 tokens",
    ]);
    expect(meters.every((meter) => attr(meter, "aria-label") === "Context used")).toBe(true);
  });

  test("the slot context wins over the engine capacity, which is the fallback", () => {
    const ownContext = renderToStaticMarkup(
      createElement(SlotActivity, {
        slots: [
          slot({ id: 0, nPast: 200, nDecoded: null }),
          slot({ id: 1, nPast: 200, nDecoded: null, context: 256 }),
        ],
        capacity: { slots: 2, context: 512 },
      }),
    );
    expect(openingTags(ownContext, "meter").map((meter) => attr(meter, "max"))).toEqual([
      "512",
      "256",
    ]);

    const capacityOnly = renderToStaticMarkup(
      createElement(SlotActivity, {
        slots: [slot({ id: 0, nPast: 200, nDecoded: null })],
        capacity: { slots: 2, context: 384 },
      }),
    );
    const meter = openingTags(capacityOnly, "meter")[0] ?? "";
    expect(attr(meter, "value")).toBe("200");
    expect(attr(meter, "max")).toBe("384");
    expect(attr(meter, "title")).toBe("200 / 384 tokens");
  });

  test("no meter is drawn when the context or the past count is unknown", () => {
    const unknownPast = slotsMarkup([slot({ id: 0, processing: true, nPast: null, context: 512 })]);
    expect(unknownPast).not.toContain("<meter");
    expect(visibleText(unknownPast)).toContain("Busy");

    const unknownContext = slotsMarkup([slot({ id: 0, processing: true, nPast: 100 })]);
    expect(unknownContext).not.toContain("<meter");
    expect(slotViews(unknownContext)).toHaveLength(1);

    const nullCapacityContext = renderToStaticMarkup(
      createElement(SlotActivity, {
        slots: [slot({ id: 0, nPast: 100 })],
        capacity: { slots: 1, context: null },
      }),
    );
    expect(nullCapacityContext).not.toContain("<meter");
  });
});

describe("RequestChart (#335 batch 92)", () => {
  test("renders nothing for an empty sample list", () => {
    expect(chartMarkup([])).toBe("");
  });

  test("falls back to a muted panel when no sample is usable", () => {
    const markup = chartMarkup([null, Number.NaN, -5, Number.POSITIVE_INFINITY]);
    expect(markup).toContain("No recent samples reported this metric.");
    expect(visibleText(markup)).toContain("Requests");
    expect(markup).not.toContain("dashboard-chart-plot");
    expect(markup).not.toContain("dashboard-chart-bin");
    expect(markup).not.toContain("Peak");
    expect(markup).not.toContain("aria-label");
  });

  test("plots newest-first samples oldest-first on a rounded axis", () => {
    const markup = chartMarkup([40, 100, 20, 60]);
    expect(barFacts(markup)).toEqual([
      { missing: "false", height: "height:60%", title: "60 tok/s" },
      { missing: "false", height: "height:20%", title: "20 tok/s" },
      { missing: "false", height: "height:100%", title: "100 tok/s" },
      { missing: "false", height: "height:40%", title: "40 tok/s" },
    ]);
    expect(axisLabels(markup)).toEqual(["100", "0"]);
    expect(visibleText(markup)).toContain("Older");
    expect(visibleText(markup)).toContain("Latest");
  });

  test("rounds the axis up to the next multiple of ten above the peak", () => {
    const midPeak = chartMarkup([44]);
    expect(axisLabels(midPeak)).toEqual(["50", "0"]);
    expect(barFacts(midPeak)[0]?.height).toBe("height:88%");

    const smallPeak = chartMarkup([3, 7]);
    expect(axisLabels(smallPeak)).toEqual(["10", "0"]);
    expect(barFacts(smallPeak).map((bar) => bar.height)).toEqual(["height:70%", "height:30%"]);

    const exactPeak = chartMarkup([70]);
    expect(axisLabels(exactPeak)).toEqual(["70", "0"]);
    expect(barFacts(exactPeak)[0]?.height).toBe("height:100%");
  });

  test("keeps a one-unit axis when every reported sample is zero", () => {
    const markup = chartMarkup([0, 0]);
    expect(axisLabels(markup)).toEqual(["1", "0"]);
    expect(barFacts(markup).map((bar) => bar.height)).toEqual(["height:0%", "height:0%"]);
    const plot = openingTags(markup, "div").find((tag) => attr(tag, "role") === "img") ?? "";
    expect(attr(plot, "aria-label")).toBe("2 of 2 requests reported. Peak 0 tok/s.");
  });

  test("turns unusable samples into zero-height missing bins", () => {
    const markup = chartMarkup([null, Number.NaN, -5, Number.POSITIVE_INFINITY, 50]);
    expect(barFacts(markup)).toEqual([
      { missing: "false", height: "height:100%", title: "50 tok/s" },
      { missing: "true", height: "height:0%", title: "Unavailable" },
      { missing: "true", height: "height:0%", title: "Unavailable" },
      { missing: "true", height: "height:0%", title: "Unavailable" },
      { missing: "true", height: "height:0%", title: "Unavailable" },
    ]);
    expect(axisLabels(markup)).toEqual(["50", "0"]);
  });

  test("the summary counts reported samples against total samples", () => {
    const markup = chartMarkup([null, 30, 10]);
    const plot = openingTags(markup, "div").find((tag) => attr(tag, "role") === "img") ?? "";
    const summary = "2 of 3 requests reported. Peak 30 tok/s.";
    expect(attr(plot, "aria-label")).toBe(summary);
    const figure = openingTags(markup, "figure")[0] ?? "";
    expect(attr(figure, "aria-label")).toBe(`Requests. ${summary}`);
    expect(visibleText(markup)).toContain("2 requests with data · tok/s");
  });

  test("hides the plot furniture from assistive tech and labels the bars region as an image", () => {
    const markup = chartMarkup([10, 20]);
    const plot = openingTags(markup, "div").find((tag) => attr(tag, "role") === "img") ?? "";
    expect(attr(plot, "aria-hidden")).toBeUndefined();
    expect(markup).toContain('<div class="dashboard-chart-axis" aria-hidden="true">');
    expect(markup).toContain('<div class="dashboard-chart-bars" aria-hidden="true">');
    expect(markup).toContain('<div class="dashboard-chart-time" aria-hidden="true">');
  });
});

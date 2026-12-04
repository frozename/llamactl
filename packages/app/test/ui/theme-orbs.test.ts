// Issue #335 — pins the theme family table (themes/index.ts), its agreement with
// tokens.css, and the ThemeOrbs picker markup. renderToStaticMarkup over pure props:
// no DOM shim, no timers, no network.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { readFileSync } from "../../src/safe-fs.js";
import {
  coerceThemeId,
  DEFAULT_THEME,
  getTheme,
  MONO_FONT_STACK,
  type ThemeId,
  THEMES,
} from "../../src/themes";
import { ThemeOrbs } from "../../src/ui/theme-orbs";

const CSS = readFileSync(new URL("../../src/themes/tokens.css", import.meta.url), "utf8");

const THEME_IDS = THEMES.map((theme) => theme.id);

const TEST_IDS = THEMES.map((theme) => `theme-orb-${theme.id}`);

/** Markup of one orb: its own <button> up to the next orb's <button>. The
 *  slice is anchored on tag boundaries because aria-selected is rendered before
 *  data-testid, so a testid-anchored slice would read the next orb's state. */
const orbMarkup = (markup: string, id: string): string => {
  const testId = `data-testid="theme-orb-${id}"`;
  const at = markup.indexOf(testId);
  if (at < 0) {
    throw new Error(`missing orb testid for ${id}`);
  }
  const start = markup.lastIndexOf("<button", at);
  const ends = TEST_IDS.filter((other) => other !== testId)
    .map((other) => markup.indexOf(`data-testid="${other}"`, at + 1))
    .filter((index) => index > -1)
    .map((index) => markup.lastIndexOf("<button", index))
    .sort((left, right) => left - right);
  return markup.slice(start, ends[0] ?? markup.length);
};

/** Every tag in a chunk of markup, in source order. */
const tags = (markup: string): string[] => markup.match(/<[^>]+>/g) ?? [];

/** The orb's own opening <button ...> tag. */
const orbTag = (markup: string, id: string): string => {
  const testId = `data-testid="theme-orb-${id}"`;
  const found = tags(markup).find((tag) => tag.startsWith("<button") && tag.includes(testId));
  if (found === undefined) {
    throw new Error(`no button tag carrying ${testId}`);
  }
  return found;
};

/** aria-selected carried by the orb button. */
const selectedOf = (markup: string): string => {
  const value = /aria-selected="([a-z]+)"/.exec(markup)?.[1];
  if (value === undefined) {
    throw new Error(`no aria-selected in ${markup.slice(0, 120)}`);
  }
  return value;
};

/** Class list of the element that owns the first class attribute. */
const classesOf = (markup: string): string[] => {
  const value = /class="([^"]*)"/.exec(markup)?.[1];
  if (value === undefined) {
    throw new Error("no class attribute in the rendered markup");
  }
  return value.split(" ");
};

/** Inline style declarations of the element that owns the first style attribute. */
const styleOf = (markup: string): string => {
  const value = /style="([^"]*)"/.exec(markup)?.[1];
  if (value === undefined) {
    throw new Error("no style attribute in the rendered markup");
  }
  return value;
};

/** --color-brand declared by that theme's block in tokens.css. */
const brandOf = (id: string): string | undefined => {
  const at = CSS.indexOf(`[data-theme="${id}"] {`);
  const block = at < 0 ? "" : CSS.slice(at, CSS.indexOf("}", at));
  return /--color-brand:\s*(#[0-9a-f]{6});/.exec(block)?.[1];
};

describe("app theme families (themes/index.ts)", () => {
  test("the table lists four ids in order", () => {
    expect(THEME_IDS).toEqual(["sirius", "ember", "clinical", "scrubs"]);
  });

  test("the table pairs each id with a variant and a label", () => {
    expect(THEMES.map((theme) => theme.mapVariant)).toEqual(["glass", "glass", "hex", "hex"]);
    expect(THEMES.map((theme) => theme.label)).toEqual(["Sirius", "Ember", "Clinical", "Scrubs"]);
  });

  test("no theme ships extra CSS vars and every theme keeps the Inter stack", () => {
    for (const theme of THEMES) {
      expect(theme.vars).toEqual({});
      expect(theme.fontFamily.startsWith("'Inter'")).toBe(true);
    }
  });

  test("the default theme is sirius", () => {
    expect(DEFAULT_THEME).toBe("sirius");
    expect(DEFAULT_THEME).toBe(THEMES[0].id);
  });

  test("the mono stack is JetBrains Mono", () => {
    expect(MONO_FONT_STACK.startsWith("'JetBrains Mono'")).toBe(true);
  });
});

describe("app theme resolution (themes/index.ts)", () => {
  test("getTheme returns the table entry for a known id", () => {
    for (const theme of THEMES) {
      expect(getTheme(theme.id)).toBe(theme);
    }
  });

  test("getTheme falls back to the first theme for an unknown id", () => {
    expect(getTheme("legacy-dark" as unknown as ThemeId)).toBe(THEMES[0]);
  });

  test("coerceThemeId passes every known id through unchanged", () => {
    for (const id of THEME_IDS) {
      expect(coerceThemeId(id)).toBe(id);
    }
  });

  test("coerceThemeId falls back to sirius for anything else", () => {
    for (const input of [null, undefined, "", "Sirius", " ember", "ember ", "beacon-dark"]) {
      expect(coerceThemeId(input)).toBe("sirius");
    }
  });
});

describe("app theme tokens (themes/tokens.css)", () => {
  test("tokens.css declares a block for every theme id", () => {
    for (const id of THEME_IDS) {
      expect(CSS.includes(`[data-theme="${id}"]`)).toBe(true);
    }
  });

  test("the :root default matches DEFAULT_THEME", () => {
    expect(CSS.includes(`:root,\n[data-theme="sirius"] {`)).toBe(true);
    expect(DEFAULT_THEME).toBe("sirius");
  });

  test("each theme block declares the expected --color-brand", () => {
    expect(brandOf("sirius")).toBe("#6366f1");
    expect(brandOf("ember")).toBe("#f59e0b");
    expect(brandOf("clinical")).toBe("#2563eb");
    expect(brandOf("scrubs")).toBe("#14b8a6");
  });
});

describe("app ThemeOrbs markup", () => {
  const markup = renderToStaticMarkup(
    createElement(ThemeOrbs, {
      activeId: "ember",
      onPick: () => undefined,
      className: "x",
      style: { gap: 9 },
      id: "orbs",
    }),
  );

  test("the root is a tablist that honours id, className and style", () => {
    expect(markup.startsWith('<div role="tablist" id="orbs"')).toBe(true);
    expect(classesOf(markup)).toEqual(["bcn-theme-orbs", "x"]);
    expect(styleOf(markup).includes("gap:9px")).toBe(true);
  });

  test("there are four orb buttons in table order", () => {
    expect(markup.split('role="tab"').length - 1).toBe(4);
    const positions = TEST_IDS.map((testId) => markup.indexOf(`data-testid="${testId}"`));
    expect(positions.every((position) => position > -1)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  test("each orb carries its own testid, label and tagline", () => {
    for (const theme of THEMES) {
      const rendered = orbMarkup(markup, theme.id);
      expect(rendered.includes(`data-testid="theme-orb-${theme.id}"`)).toBe(true);
      expect(orbTag(markup, theme.id).includes(`title="${theme.label} — ${theme.tagline}"`)).toBe(
        true,
      );
    }
  });

  test("only the active orb is selected and carries the ring", () => {
    expect(markup.split('aria-selected="true"').length - 1).toBe(1);
    expect(markup.split('aria-hidden="true"').length - 1).toBe(1);
    for (const id of THEME_IDS) {
      const rendered = orbMarkup(markup, id);
      expect(selectedOf(rendered)).toBe(id === "ember" ? "true" : "false");
      expect(rendered.includes('aria-hidden="true"')).toBe(id === "ember");
    }
  });

  test("only the hex clinical orb draws the inner ring shadow", () => {
    for (const id of THEME_IDS) {
      expect(orbMarkup(markup, id).includes("box-shadow:inset 0 0 0 1.5px #faf9f7")).toBe(
        id === "clinical",
      );
    }
  });

  test("each orb background matches that theme's --color-brand", () => {
    for (const id of THEME_IDS) {
      const background = /background:(#[0-9a-f]{6})/.exec(orbMarkup(markup, id))?.[1];
      expect(background).toBe(brandOf(id));
    }
  });

  test("the ring and aria-selected follow activeId", () => {
    for (const activeId of THEME_IDS) {
      const rendered = renderToStaticMarkup(
        createElement(ThemeOrbs, {
          activeId,
          onPick: () => undefined,
        }),
      );
      expect(rendered.split('aria-selected="true"').length - 1).toBe(1);
      expect(rendered.split('aria-hidden="true"').length - 1).toBe(1);
      for (const id of THEME_IDS) {
        const orb = orbMarkup(rendered, id);
        expect(selectedOf(orb)).toBe(id === activeId ? "true" : "false");
        expect(orb.includes('aria-hidden="true"')).toBe(id === activeId);
      }
    }
  });
});

describe("app ThemeOrbs onPick", () => {
  test("each orb calls onPick with its own theme id", () => {
    const picked: ThemeId[] = [];
    const tree = ThemeOrbs({
      activeId: "sirius",
      onPick: (id) => picked.push(id),
    });
    const children = (
      tree as unknown as {
        props: {
          children: readonly {
            props: { onClick: () => void; "data-testid": string };
          }[];
        };
      }
    ).props.children;
    expect(children.length).toBe(4);
    for (const child of children) {
      child.props.onClick();
    }
    expect(picked).toEqual(THEME_IDS);
  });
});

// packages/app/test/console/chat-reply.test.ts
// Issue #335 batch 157 — pins ChatReply: the generation stats row (stream
// rate carries the ≈ prefix and the browser-measured title, engine rate the
// engine-reported title, zero outputTokens still renders because the guard
// is `=== undefined` not a falsy check), the thinking details (open only
// while pending with reasoning and no reply yet, "Thinking…" ellipsis and
// the reasoning-token count only then), the status line ("Waiting for a
// reply…" only while pending with nothing at all), the stopped label, the
// markdown guards (javascript: hrefs neutered, images disallowed, raw HTML
// escaped away via skipHtml, links carry rel="noreferrer noopener") and the
// code-block figcaption labels (case-insensitive language lookup, verbatim
// fallback for unknown languages, "Text" for bare fences).
// renderToStaticMarkup over pure props: no DOM shim, no timers, no network.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ChatProgress } from "../../src/console/chat-client";

import { ChatReply } from "../../src/console/views/chat-reply";

function markup(
  reply: ChatProgress,
  opts?: { pending?: boolean; stopped?: boolean; model?: string },
): string {
  return renderToStaticMarkup(
    createElement(ChatReply, {
      reply,
      model: opts?.model ?? "m1",
      pending: opts?.pending ?? false,
      stopped: opts?.stopped ?? false,
    }),
  );
}

function progress(input: {
  reply?: string;
  reasoning?: string;
  outputTokens?: number;
  reasoningTokens?: number;
  rate?: { value: number; source: "engine" | "stream" };
}): ChatProgress {
  return {
    reply: input.reply ?? "",
    reasoning: input.reasoning ?? "",
    // exactOptionalPropertyTypes: an absent field must stay absent, not be
    // assigned undefined — the component's `=== undefined` guards and the
    // props it receives depend on that.
    ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
    ...(input.reasoningTokens !== undefined ? { reasoningTokens: input.reasoningTokens } : {}),
    ...(input.rate !== undefined ? { rate: input.rate } : {}),
  };
}

describe("ChatReply generation stats (#335 batch 157)", () => {
  test("stream rate renders the ≈ prefix and the browser-measured title", () => {
    const out = markup(progress({ reply: "ok", rate: { value: 12.345, source: "stream" } }));
    expect(out).toContain(
      '<span class="chat-metric" title="Approximate rate measured across streamed output in this browser">≈12.3 tok/s</span>',
    );
  });

  test("engine rate renders the engine title with one decimal and no ≈", () => {
    const out = markup(progress({ reply: "ok", rate: { value: 9, source: "engine" } }));
    expect(out).toContain(
      '<span class="chat-metric" title="Engine-reported decode rate">9.0 tok/s</span>',
    );
    expect(out).not.toContain("≈");
  });

  test("no rate renders no tok/s metric at all", () => {
    expect(markup(progress({ reply: "ok" }))).not.toContain("tok/s");
  });

  test("outputTokens 0 still renders the tokens metric", () => {
    // Pins the `=== undefined` guard: a falsy check would drop the 0.
    const out = markup(progress({ reply: "ok", outputTokens: 0 }));
    expect(out).toContain('<span class="chat-metric">0 tokens</span>');
  });

  test("absent outputTokens renders no tokens metric in the heading", () => {
    const out = markup(progress({ reply: "ok" }));
    expect(out).not.toContain("tokens");
  });

  test("the model name renders as a speaker span inside the heading", () => {
    const out = markup(progress({ reply: "ok" }), { model: "m1" });
    expect(out).toContain('<div class="chat-reply-heading"><span class="chat-speaker">m1</span>');
  });
});

describe("ChatReply thinking block (#335 batch 157)", () => {
  test("pending with reasoning and no reply opens the details with ellipsis and token count", () => {
    const out = markup(progress({ reasoning: "hmm", reasoningTokens: 3 }), { pending: true });
    expect(out).toContain('<details class="chat-thinking" open="">');
    expect(out).toContain("<span>Thinking…</span>");
    expect(out).toContain('<span class="chat-metric">3 tokens</span>');
  });

  test("pending with a reply closes the details, drops the ellipsis and renders the reply", () => {
    const out = markup(progress({ reasoning: "why", reply: "done" }), { pending: true });
    expect(out).toContain('<details class="chat-thinking"><summary><span>Thinking</span>');
    expect(out).not.toContain("open");
    expect(out).not.toContain("Thinking…");
    expect(out).toContain('<div class="chat-markdown"><p>done</p></div>');
  });

  test("not pending with reasoning only renders a closed details showing Thinking", () => {
    const out = markup(progress({ reasoning: "hmm" }));
    expect(out).toContain('<details class="chat-thinking"><summary><span>Thinking</span>');
    expect(out).not.toContain("open");
  });

  test("absent reasoningTokens renders no token span in the summary", () => {
    const out = markup(progress({ reasoning: "hmm" }), { pending: true });
    expect(out).not.toContain("tokens");
  });

  test("empty reasoning renders no thinking block at all", () => {
    expect(markup(progress({ reasoning: "" }), { pending: true })).not.toContain("chat-thinking");
  });
});

describe("ChatReply status lines (#335 batch 157)", () => {
  test("pending with nothing yet renders the waiting status line", () => {
    const out = markup(progress({ reply: "", reasoning: "" }), { pending: true });
    expect(out).toContain('<p role="status">Waiting for a reply…</p>');
  });

  test("pending with reasoning only drops the waiting status line", () => {
    const out = markup(progress({ reasoning: "thinking about it" }), { pending: true });
    expect(out).not.toContain("Waiting for a reply");
  });

  test("not pending with an empty reply drops the waiting status line", () => {
    expect(markup(progress({ reply: "" }))).not.toContain("Waiting for a reply");
  });

  test("stopped renders the Stopped speaker span, un-stopped does not", () => {
    expect(markup(progress({ reply: "ok" }), { stopped: true })).toContain(
      '<span class="chat-speaker">Stopped</span>',
    );
    expect(markup(progress({ reply: "ok" }), { stopped: false })).not.toContain("Stopped");
  });
});

describe("ChatReply markdown safety (#335 batch 157)", () => {
  test("bold and links render with target and noreferrer rel", () => {
    const out = markup(progress({ reply: "Hi **42** [x](https://e.com)" }));
    expect(out).toContain("<strong>42</strong>");
    expect(out).toContain(
      '<a href="https://e.com" target="_blank" rel="noreferrer noopener">x</a>',
    );
  });

  test("javascript: hrefs are neutered to an empty href", () => {
    const out = markup(progress({ reply: "[a](javascript:alert(1))" }));
    expect(out).toContain('<a href="" target="_blank" rel="noreferrer noopener">a</a>');
    expect(out).not.toContain("javascript:");
  });

  test("images are disallowed entirely", () => {
    expect(markup(progress({ reply: "![i](a.png)" }))).not.toContain("<img");
  });

  test("raw HTML is escaped away via skipHtml", () => {
    const out = markup(progress({ reply: "<b>raw</b>" }));
    // Without skipHtml react-markdown would render the raw node instead;
    // without the escape guard the text would appear as &lt;b&gt;raw&lt;/b&gt;.
    expect(out).toContain('<div class="chat-markdown"><p>raw</p></div>');
    expect(out).not.toContain("&lt;");
    expect(out).not.toContain("<b>");
  });
});

describe("ChatReply code block captions (#335 batch 157)", () => {
  test("a py fence captions as Python inside the figure/pre wrapper", () => {
    const out = markup(progress({ reply: "```py\nprint(1)\n```" }));
    expect(out).toContain(
      '<figure class="chat-code-block"><figcaption>Python</figcaption><pre tabindex="0">',
    );
  });

  test("the caption lookup is case-insensitive but the language class is kept", () => {
    const out = markup(progress({ reply: "```PY\nprint(1)\n```" }));
    expect(out).toContain("<figcaption>Python</figcaption>");
    expect(out).toContain("language-PY");
  });

  test("a bare fence captions as Text", () => {
    const out = markup(progress({ reply: "```\nplain\n```" }));
    expect(out).toContain("<figcaption>Text</figcaption>");
  });

  test("an unknown language captions verbatim", () => {
    const out = markup(progress({ reply: "```Weird\nx\n```" }));
    expect(out).toContain("<figcaption>Weird</figcaption>");
  });
});

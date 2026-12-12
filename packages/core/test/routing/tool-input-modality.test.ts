// Part of #557
import { describe, expect, test } from "bun:test";

import {
  checkRouteCapabilities,
  deriveRequestFeatures,
  LIBOSMOS_PROXY_CAPABILITIES,
  type RequiredFeatures,
} from "../../src/routing/capabilities.js";

function anthropicFeatures(messages: unknown): RequiredFeatures {
  return deriveRequestFeatures({
    operation: "generate",
    ingressProtocol: "anthropic-messages",
    stream: false,
    nativeBody: { messages },
  });
}

function toolConversation(input: Record<string, unknown>): unknown[] {
  return [
    { role: "user", content: "read it" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "open", input }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    },
  ];
}

function expectTextOnlyAndLibosmosCompatible(features: RequiredFeatures): void {
  expect(features.modalities).toEqual(["text"]);
  expect(checkRouteCapabilities(features, LIBOSMOS_PROXY_CAPABILITIES)).toBeNull();
}

describe("tool input modality derivation", () => {
  test("M1: modality-looking keys inside tool_use input do not require that modality", () => {
    const features = anthropicFeatures(toolConversation({ type: "file", path: "src/a.ts" }));

    expectTextOnlyAndLibosmosCompatible(features);
  });

  test("M2: nested modality-looking records inside tool_use input stay tool arguments", () => {
    const features = anthropicFeatures(
      toolConversation({
        attachments: [
          { type: "image", url: "x" },
          { type: "input_audio", data: "x" },
        ],
        kind: { type: "document" },
      }),
    );

    expectTextOnlyAndLibosmosCompatible(features);
  });

  test("M3: server and MCP tool_use input records stay tool arguments", () => {
    const blocks: Record<string, unknown>[] = [
      {
        type: "server_tool_use",
        id: "s1",
        name: "fetch",
        input: { type: "image" },
      },
      {
        type: "mcp_tool_use",
        id: "s1",
        name: "fetch",
        server_name: "m",
        input: { type: "image" },
      },
    ];

    for (const block of blocks) {
      const features = anthropicFeatures([
        { role: "user", content: "fetch it" },
        { role: "assistant", content: [block] },
      ]);

      expectTextOnlyAndLibosmosCompatible(features);
    }
  });

  test("G1: a user image block still requires the image modality", () => {
    const features = anthropicFeatures([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AAAA" },
          },
        ],
      },
    ]);

    expect(features.modalities).toContain("image");
    expect(checkRouteCapabilities(features, LIBOSMOS_PROXY_CAPABILITIES)).toEqual({
      reason: "unsupported-modality",
      modality: "image",
    });
  });

  test("G2: an image inside tool_result content still requires the image modality", () => {
    const features = anthropicFeatures([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "open", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AAAA" },
              },
            ],
          },
        ],
      },
    ]);

    expect(features.modalities).toContain("image");
    expect(checkRouteCapabilities(features, LIBOSMOS_PROXY_CAPABILITIES)).toEqual({
      reason: "unsupported-modality",
      modality: "image",
    });
  });

  test("G3: a modality-looking tool_use input still marks the request as using tools", () => {
    const features = anthropicFeatures(toolConversation({ type: "file", path: "src/a.ts" }));

    expect(features.tools).toBe(true);
  });

  test("G4: an input_image in Responses function_call_output still requires the image modality", () => {
    const features = deriveRequestFeatures({
      operation: "generate",
      ingressProtocol: "openai-responses",
      stream: false,
      nativeBody: {
        input: [
          {
            type: "function_call_output",
            call_id: "c",
            output: [{ type: "input_image", image_url: "data:image/png;base64,x" }],
          },
        ],
      },
    });

    expect(features.modalities).toContain("image");
    expect(checkRouteCapabilities(features, LIBOSMOS_PROXY_CAPABILITIES)).toEqual({
      reason: "unsupported-modality",
      modality: "image",
    });
  });
});

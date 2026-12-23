import { describe, expect, test } from "bun:test";

import type { ResidencyApplyProfileResult } from "../src/residency/apply-profile.js";

import {
  createManagedProfileDemandGateway,
  type ManagedProfileDemandBinding,
  type ManagedProfileDemandGatewayOptions,
  type ManagedProfileDemandOwner,
  type ManagedProfileDemandState,
  type ManagedProfileParkingEvent,
} from "../src/proxy/managed-profile-demand-gateway.js";
import { createManagedProfileParkingCapture } from "../src/proxy/managed-profile-parking-capture.js";
import { type OwnerCutoffWork, OwnerProfileCutoff } from "../src/residency/owner-profile-cutoff.js";

const alpha = { alias: "alpha-id", ownerNodeId: "mac", profile: "alpha", workload: "alpha-run" };
const beta = { alias: "beta-id", ownerNodeId: "mac", profile: "beta", workload: "beta-host" };
const gamma = { alias: "gamma-id", ownerNodeId: "z13", profile: "gamma", workload: "gamma-run" };

function request(model = alpha.alias, signal?: AbortSignal): Request {
  return new Request("https://gateway.invalid/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer caller-test", "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], stream: true }),
    ...(signal === undefined ? {} : { signal }),
  });
}

function selected(profile: string, workload: string): ManagedProfileDemandState {
  return {
    ownerNodeId: "mac",
    ledger: "available",
    profile: { kind: "selected", profile },
    claims: [{ workload, state: "resident" }],
    leases: [{ workload, phase: "open" }],
  };
}

function result(overrides: Partial<ResidencyApplyProfileResult> = {}): ResidencyApplyProfileResult {
  return {
    node: "mac",
    to: alpha.profile,
    from: beta.profile,
    dryRun: false,
    outcome: "stops-and-starts-ran",
    ok: true,
    steps: [],
    deferred: [],
    ...overrides,
  };
}

type Fixture = {
  calls: string[];
  owner: ManagedProfileDemandOwner;
  setState: (value: ManagedProfileDemandState) => void;
  gateway: (
    limits?: ManagedProfileDemandGatewayOptions["limits"],
  ) => (req: Request) => Promise<Response>;
};

function fixture(overrides: Partial<ManagedProfileDemandOwner> = {}): Fixture {
  let state = selected(beta.profile, beta.workload);
  const calls: string[] = [];
  const owner: ManagedProfileDemandOwner = {
    readState: () => Promise.resolve(state),
    apply: (profile) => {
      calls.push(`switch:${profile}`);
      state = selected(profile, alpha.workload);
      return Promise.resolve(result());
    },
    hasServingModel: (alias) => {
      calls.push(`listed:${alias}`);
      return Promise.resolve(true);
    },
    chat: (req) => {
      calls.push("chat");
      return Promise.resolve(
        new Response(req.body, { headers: { "content-type": "text/event-stream" } }),
      );
    },
    ...overrides,
  };
  return {
    calls,
    owner,
    setState: (value: ManagedProfileDemandState): void => {
      state = value;
    },
    gateway: (
      limits?: ManagedProfileDemandGatewayOptions["limits"],
    ): ((req: Request) => Promise<Response>) =>
      createManagedProfileDemandGateway({
        bindings: [alpha, beta, gamma],
        ownerFor: () => owner,
        fallback: (req): Response => {
          calls.push("fallback");
          return new Response(req.body, { status: 202 });
        },
        ...(limits === undefined ? {} : { limits }),
      }),
  };
}

function overSizedRequest(): Request {
  return new Request(request().url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      start(controller): void {
        controller.enqueue(new Uint8Array(33).fill(97));
        controller.close();
      },
    }),
  });
}

async function code(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe("resident-only managed aliases", () => {
  const residentOnly = { ...alpha, activationMode: "resident-only" } as const;

  function gateway(
    f: Fixture,
    events: ManagedProfileParkingEvent[] = [],
  ): ReturnType<Fixture["gateway"]> {
    return createManagedProfileDemandGateway({
      bindings: [residentOnly],
      ownerFor: () => f.owner,
      fallback: () => new Response(null, { status: 202 }),
      observeParking: (event) => {
        events.push(event);
        return undefined;
      },
      limits: { busyRetryWaitMs: 50 },
    });
  }

  test("refuses a cold alias immediately without checking admission or parking", async () => {
    const fields: ManagedProfileParkingEvent[] = [];
    const f = fixture({
      apply: () => {
        f.calls.push("apply");
        return Promise.resolve(
          result({
            ok: false,
            outcome: "busy",
            refusal: { reason: "NodeBusy", detail: "incumbent handoff is active" },
          }),
        );
      },
    });
    const response = await gateway(f, fields)(request());
    expect(response.status).toBe(503);
    expect(response.headers.has("retry-after")).toBe(false);
    expect(await code(response)).toBe("managed_profile_not_resident");
    expect(f.calls).toEqual([]);
    expect(fields).toEqual([]);
  });

  test("leaves an explicitly unloaded selected workload for the operator to repair", async () => {
    const f = fixture();
    f.setState({
      ...selected(alpha.profile, alpha.workload),
      claims: [],
      leases: [{ workload: alpha.workload, phase: "unloaded" }],
    });
    const response = await gateway(f)(request());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe("managed_profile_not_resident");
    expect(f.calls).toEqual([]);
  });

  test("streams the exact alias after the operator selects and loads the profile", async () => {
    const f = fixture();
    const route = gateway(f);
    f.setState(selected(alpha.profile, alpha.workload));
    const response = await route(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(((await response.json()) as { model: string }).model).toBe(alpha.alias);
    expect(f.calls).toEqual(["listed:alpha-id", "chat"]);
  });

  test("rechecks the workload lease if the owner begins draining during warm verification", async () => {
    const f = fixture({
      hasServingModel: () => {
        f.setState({
          ...selected(alpha.profile, alpha.workload),
          leases: [{ workload: alpha.workload, phase: "draining" }],
        });
        return Promise.resolve(true);
      },
    });
    f.setState(selected(alpha.profile, alpha.workload));
    const response = await gateway(f)(request());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe("managed_profile_warming");
    expect(f.calls).toEqual([]);
  });

  test("does not join an in-flight cold switch on a sibling alias of the same profile", async () => {
    const attempted = Promise.withResolvers<boolean>();
    const settle = Promise.withResolvers<ResidencyApplyProfileResult>();
    const f = fixture({
      apply: () => {
        f.calls.push("apply");
        attempted.resolve(true);
        return settle.promise;
      },
    });
    const onDemandAlias = "alpha-on-demand";
    const route = createManagedProfileDemandGateway({
      bindings: [residentOnly, { ...alpha, alias: onDemandAlias, activationMode: "on-demand" }],
      ownerFor: () => f.owner,
      fallback: () => new Response(null, { status: 202 }),
      limits: { waitMs: 100 },
    });
    const switching = route(request(onDemandAlias));
    try {
      await attempted.promise;
      const response = await route(request(alpha.alias));
      expect(response.status).toBe(503);
      expect(await code(response)).toBe("managed_profile_not_resident");
      expect(f.calls).toEqual(["apply"]);
    } finally {
      f.setState(selected(alpha.profile, alpha.workload));
      settle.resolve(result());
      await switching;
    }
  });

  test("rejects unknown activation mode at the configuration boundary", () => {
    const f = fixture();
    const binding = {
      ...alpha,
      activationMode: "resident",
    } as unknown as ManagedProfileDemandBinding;
    expect(() =>
      createManagedProfileDemandGateway({
        bindings: [binding],
        ownerFor: () => f.owner,
        fallback: () => new Response(null, { status: 202 }),
      }),
    ).toThrow("invalid managed profile demand activation mode");
  });
});

describe("managed profile demand routing", () => {
  test("activates only the named profile then checks its serving alias and streams unchanged body", async () => {
    const f = fixture();
    const response = await f.gateway()(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(((await response.json()) as { model: string }).model).toBe(alpha.alias);
    expect(f.calls).toEqual(["switch:alpha", "listed:alpha-id", "chat"]);
  });

  test("already-resident aliases do not start a switch and unmapped traffic gets its original body", async () => {
    const f = fixture();
    const gateway = f.gateway();
    const warm = await gateway(request(beta.alias));
    expect(warm.status).toBe(200);
    const unmapped = await gateway(request("ALPHA-ID"));
    expect(unmapped.status).toBe(202);
    expect(((await unmapped.json()) as { model: string }).model).toBe("ALPHA-ID");
    expect(f.calls).toEqual(["listed:beta-id", "chat", "fallback"]);
  });

  test("joins the same switch within the cap but bounds competing and excess requests", async () => {
    const attempted = Promise.withResolvers<boolean>();
    const settle = Promise.withResolvers<ResidencyApplyProfileResult>();
    const f = fixture({
      apply: () => {
        f.calls.push("switch:alpha");
        attempted.resolve(true);
        return settle.promise;
      },
    });
    const gateway = f.gateway({ maxWaitingPerOwner: 2 });
    const first = gateway(request());
    await attempted.promise;
    const joined = gateway(request());
    // Requests parse their bodies asynchronously; the sibling's response
    // proves admission had time to occur before the excess join.
    const competing = await gateway(request(beta.alias));
    expect(competing.status).toBe(429);
    expect(competing.headers.get("retry-after")).toBe("1");
    expect(await code(competing)).toBe("managed_profile_busy");
    expect((await gateway(request())).status).toBe(429);
    f.setState(selected(alpha.profile, alpha.workload));
    settle.resolve(result());
    expect((await first).status).toBe(200);
    expect((await joined).status).toBe(200);
    expect(f.calls.filter((name) => name === "switch:alpha")).toHaveLength(1);
  });

  test("returns terminal overload without switching or parking an infeasible cutoff", async () => {
    const cutoff = new OwnerProfileCutoff({
      classify: (): OwnerCutoffWork => ({ ordering: { kind: "independent" } }),
      verifyExclusiveIngress: (): boolean => true,
      maxSwitchWaitMs: 1_000,
    });
    const calls: string[] = [];
    const apply = cutoff.apply(
      alpha.ownerNodeId,
      () => {
        calls.push("switch");
        return Promise.resolve(result());
      },
      new AbortController().signal,
    );
    const f = fixture({
      apply: (to) => {
        calls.push("reserve");
        const parkedAtMs = Date.now();
        return apply({
          requestId: "gateway-a:too-late",
          independent: true,
          from: beta.profile,
          to,
          expectedOperationId: "selected-beta",
          parkedAtMs,
          firstResponseDeadlineMs: parkedAtMs + 250,
          switchMs: 100,
          readinessMs: 100,
          prefillMs: 100,
        });
      },
    });
    const response = await f.gateway({ busyRetryWaitMs: 2_000 })(request());
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { type: "overloaded_error", code: "managed_profile_busy" },
    });
    expect(response.headers.has("retry-after")).toBe(false);
    expect(calls).toEqual(["reserve"]);
    expect(f.calls).toEqual([]);
  });

  test("returns retry when the native owner is busy without forwarding or reapplying", async () => {
    const f = fixture({
      apply: () => {
        f.calls.push("apply");
        return Promise.resolve(
          result({
            ok: false,
            outcome: "failed",
            steps: [
              {
                action: "drain",
                workload: beta.workload,
                status: "failed",
                detail: "drain timeout",
              },
            ],
          }),
        );
      },
    });
    const response = await f.gateway()(request());
    expect(response.status).toBe(429);
    expect(await code(response)).toBe("managed_profile_busy");
    expect(f.calls).toEqual(["apply"]);
  });

  test("a success report is insufficient if owner is warming or the alias belongs elsewhere", async () => {
    const warming = fixture({ hasServingModel: () => Promise.resolve(false) });
    const response = await warming.gateway()(request());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe("managed_profile_warming");
    expect(warming.calls).toEqual(["switch:alpha"]);

    const wrong = fixture({
      apply: () => Promise.resolve(result()),
    });
    const stale = await wrong.gateway()(request());
    expect(stale.status).toBe(503);
    expect(await code(stale)).toBe("managed_profile_unverified");
    expect(wrong.calls).toEqual([]);

    const other = fixture({
      apply: () => Promise.resolve(result({ node: "other" })),
    });
    expect(await code(await other.gateway()(request()))).toBe("managed_profile_unverified");
    expect(other.calls).toEqual([]);
  });

  test("readiness sampling cannot serve through a concurrent profile change", async () => {
    const f = fixture({
      hasServingModel: () => {
        f.setState(selected(beta.profile, beta.workload));
        return Promise.resolve(true);
      },
    });
    const response = await f.gateway()(request());
    expect(response.status).toBe(503);
    expect(await code(response)).toBe("managed_profile_unverified");
    expect(f.calls).toEqual(["switch:alpha"]);
  });

  test("preserves cancelled and uncertain control outcomes and never falls back", async () => {
    const cancelled = fixture({
      apply: () => Promise.resolve(result({ ok: false, outcome: "cancelled" })),
    });
    expect(await code(await cancelled.gateway()(request()))).toBe("managed_profile_cancelled");
    expect(cancelled.calls).toEqual([]);

    const uncertain = fixture({
      apply: () => {
        uncertain.calls.push("apply");
        return Promise.reject(new Error("lost control response"));
      },
    });
    const gateway = uncertain.gateway();
    expect(await code(await gateway(request()))).toBe("managed_profile_unverified");
    expect(await code(await gateway(request()))).toBe("managed_profile_unverified");
    expect(uncertain.calls).toEqual(["apply"]);
    uncertain.setState(selected(alpha.profile, alpha.workload));
    expect((await gateway(request())).status).toBe(200);
    expect(uncertain.calls).toEqual(["apply", "listed:alpha-id", "chat"]);
  });

  test("rejects an oversize stream and unsupported mapped payloads before any owner calls", async () => {
    const f = fixture({
      readState: () => {
        throw new Error("should not check owner");
      },
    });
    expect((await f.gateway({ maxBodyBytes: 32 })(overSizedRequest())).status).toBe(413);
    const req = new Request(request().url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: alpha.alias, messages: [], via: "other" }),
    });
    expect((await f.gateway()(req)).status).toBe(400);
    expect(f.calls).toEqual([]);
  });

  test("a timed-out or disconnected waiter leaves launched owner evidence available to later callers", async () => {
    const attempted = Promise.withResolvers<boolean>();
    const settle = Promise.withResolvers<ResidencyApplyProfileResult>();
    const f = fixture({
      apply: () => {
        f.calls.push("apply");
        attempted.resolve(true);
        return settle.promise;
      },
    });
    const gateway = f.gateway({ waitMs: 25, maxWaitingPerOwner: 1 });
    const abort = new AbortController();
    const first = gateway(request(alpha.alias, abort.signal));
    await attempted.promise;
    abort.abort();
    expect((await first).status).toBe(499);
    expect(await code(await gateway(request()))).toBe("managed_profile_warming");
    f.setState(selected(alpha.profile, alpha.workload));
    const joined = gateway(request());
    settle.resolve(result());
    expect((await joined).status).toBe(200);
    expect(f.calls).toEqual(["apply", "listed:alpha-id", "chat"]);
  });
});

test("accepts Pi's initial tools and follow-up reasoning and tool-result turns unchanged", async () => {
  const initial = {
    model: alpha.alias,
    messages: [{ role: "user", content: "Call square with n=2 once." }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 140,
    temperature: 0,
    tools: [
      {
        type: "function",
        function: {
          name: "square",
          description: "Square one integer.",
          parameters: {
            type: "object",
            properties: { n: { type: "integer" } },
            required: ["n"],
          },
        },
      },
    ],
    tool_choice: "required",
  };
  const toolResult = {
    ...initial,
    messages: [
      ...initial.messages,
      {
        role: "assistant",
        content: null,
        reasoning_content: "Call square n=2 once.",
        tool_calls: [
          {
            id: "call_lqh9ltwi6y3ay007aebx",
            type: "function",
            function: { name: "square", arguments: '{"n":2}' },
          },
        ],
      },
      { role: "tool", content: "4", tool_call_id: "call_lqh9ltwi6y3ay007aebx" },
      { role: "user", content: "Use the tool result and return only the digit." },
    ],
    max_tokens: 150,
    tool_choice: "none",
  };
  const f = fixture();
  const gateway = f.gateway();
  for (const payload of [initial, toolResult]) {
    const body = JSON.stringify(payload);
    const res = await gateway(
      new Request(request().url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(body);
  }
  expect(f.calls).toEqual(["switch:alpha", "listed:alpha-id", "chat", "listed:alpha-id", "chat"]);
});

test("forwards a tool history whose middle turn replays an 84Ki reasoning block", async () => {
  const body = JSON.stringify({
    model: alpha.alias,
    messages: [
      { role: "user", content: "Call square with n=2 once." },
      {
        role: "assistant",
        content: null,
        reasoning_content: "r".repeat(84_781),
        tool_calls: [
          {
            id: "call_long",
            type: "function",
            function: { name: "square", arguments: '{"n":2}' },
          },
        ],
      },
      { role: "tool", content: "4", tool_call_id: "call_long" },
    ],
    stream: true,
    tools: [
      {
        type: "function",
        function: {
          name: "square",
          parameters: {
            type: "object",
            properties: { n: { type: "integer" } },
            required: ["n"],
          },
        },
      },
    ],
  });
  const f = fixture();
  const response = await f.gateway()(postChat(body));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
  expect(f.calls).toEqual(["switch:alpha", "listed:alpha-id", "chat"]);
});

test("a long cold-start allowance applies to the exact alias only", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<boolean>();
  const betaOwner = fixture();
  betaOwner.setState({ ...selected(beta.profile, beta.workload), ownerNodeId: "z13" });
  const gateway = createManagedProfileDemandGateway({
    bindings: [
      { ...alpha, activationWaitMs: 480_000 },
      { ...beta, ownerNodeId: "z13" },
    ],
    ownerFor: (node) => ({
      ...(node === "mac" ? f.owner : betaOwner.owner),
      hasServingModel: (): Promise<boolean> => gate.promise,
    }),
    fallback: () => new Response(null, { status: 501 }),
    limits: { waitMs: 5 },
  });
  const cold = gateway(request());
  const other = await gateway(request(beta.alias));
  expect(await code(other)).toBe("managed_profile_warming");
  gate.resolve(true);
  const served = await cold;
  expect(served.status).toBe(200);
  expect((await served.json()) as { model: string }).toMatchObject({ model: alpha.alias });
  expect(f.calls.filter((call) => call === "chat")).toHaveLength(1);
  expect(betaOwner.calls).toHaveLength(0);
});

test("rejects out-of-range explicit cold-start allowances before settling any owner", () => {
  const f = fixture();
  for (const activationWaitMs of [0, 1.5, 600_001]) {
    expect(() =>
      createManagedProfileDemandGateway({
        bindings: [{ ...alpha, activationWaitMs }],
        ownerFor: () => f.owner,
        fallback: () => new Response(null, { status: 501 }),
      }),
    ).toThrow(RangeError);
  }
  expect(f.calls).toHaveLength(0);
});

test("caps the wait for owner model availability, and a late probe cannot dispatch", async () => {
  const probe = Promise.withResolvers<boolean>();
  const f = fixture({ hasServingModel: () => probe.promise });
  const res = await f.gateway({ waitMs: 25 })(request());
  expect(await code(res)).toBe("managed_profile_warming");
  probe.resolve(true);
  await Promise.resolve();
  expect(f.calls).toEqual(["switch:alpha"]);
});

test("repairs an explicitly unloaded selected workload, but does not replay an ambiguous repair", async () => {
  const missing = selected(alpha.profile, alpha.workload);
  missing.claims = [];
  missing.leases = [{ workload: alpha.workload, phase: "unloaded" }];
  const calls: [string, string | undefined][] = [];
  const f = fixture({
    apply: (profile, from) => {
      calls.push([profile, from]);
      return Promise.reject(new Error("lost repair response"));
    },
  });
  f.setState(missing);
  const gateway = f.gateway();
  expect(await code(await gateway(request()))).toBe("managed_profile_unverified");
  expect(await code(await gateway(request()))).toBe("managed_profile_unverified");
  expect(calls).toEqual([[alpha.profile, alpha.profile]]);
  f.setState(selected(alpha.profile, alpha.workload));
  expect((await gateway(request())).status).toBe(200);
});

test("does not repair a selected workload during loading or before its lease reopens", async () => {
  const f = fixture();
  const gateway = f.gateway();
  const loading = selected(alpha.profile, alpha.workload);
  loading.claims = [{ workload: alpha.workload, state: "pending" }];
  loading.leases = [{ workload: alpha.workload, phase: "unloaded" }];
  f.setState(loading);
  expect(await code(await gateway(request()))).toBe("managed_profile_warming");
  const notOpen = selected(alpha.profile, alpha.workload);
  notOpen.leases = [];
  f.setState(notOpen);
  expect(await code(await gateway(request()))).toBe("managed_profile_warming");
  expect(f.calls).toEqual([]);
});

test("an in-flight profile on one owner does not block another owner", async () => {
  const started = Promise.withResolvers<boolean>();
  const switchMac = Promise.withResolvers<ResidencyApplyProfileResult>();
  const f = fixture({
    apply: () => {
      started.resolve(true);
      return switchMac.promise;
    },
  });
  const ready = { ...selected(gamma.profile, gamma.workload), ownerNodeId: gamma.ownerNodeId };
  const z13: ManagedProfileDemandOwner = {
    ...f.owner,
    readState: () => Promise.resolve(ready),
    apply: () => Promise.reject(new Error("already selected")),
  };
  const gateway = createManagedProfileDemandGateway({
    bindings: [alpha, gamma],
    ownerFor: (id) => (id === "mac" ? f.owner : z13),
    fallback: () => new Response(null, { status: 418 }),
  });
  const mac = gateway(request());
  await started.promise;
  expect((await gateway(request(gamma.alias))).status).toBe(200);
  f.setState(selected(alpha.profile, alpha.workload));
  switchMac.resolve(result());
  expect((await mac).status).toBe(200);
});

function textPart(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

const piAcpChat = {
  model: alpha.alias,
  messages: [
    { role: "system", content: "Use the tool for this fixture." },
    { role: "user", content: [textPart("Read "), textPart("sample.txt.")] },
  ],
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 120,
  tools: [
    {
      type: "function",
      function: {
        name: "read",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ],
};

function postChat(body: string): Request {
  return new Request(request().url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

const reasoningEfforts = ["none", "off", "minimal", "low", "medium", "high", "xhigh"];

function reasoningControls(effort: string): Record<string, unknown> {
  return {
    reasoning_effort: effort,
    chat_template_kwargs: { reasoning_effort: effort, enable_thinking: effort !== "off" },
  };
}

function reasoningChatBody(controls: Record<string, unknown>, tools = false): string {
  const base = tools
    ? { ...piAcpChat }
    : { model: alpha.alias, messages: [{ role: "user", content: "hello" }] };
  return JSON.stringify({ ...base, ...controls });
}

test.each(reasoningEfforts)(
  "forwards reasoning controls on text chat byte-identically (%s)",
  async (effort) => {
    const f = fixture();
    const body = reasoningChatBody(reasoningControls(effort));
    const response = await f.gateway()(postChat(body));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
  },
);

test.each(reasoningEfforts)(
  "forwards reasoning controls on streamed function-tools chat byte-identically (%s)",
  async (effort) => {
    const f = fixture();
    const body = reasoningChatBody(reasoningControls(effort), true);
    const response = await f.gateway()(postChat(body));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
  },
);

test("forwards either reasoning control alone byte-identically", async () => {
  const controls: Record<string, unknown>[] = [
    { reasoning_effort: "low" },
    { chat_template_kwargs: {} },
    { chat_template_kwargs: { reasoning_effort: "minimal" } },
    { chat_template_kwargs: { enable_thinking: false } },
  ];
  for (const control of controls) {
    for (const tools of [false, true]) {
      const f = fixture();
      const body = reasoningChatBody(control, tools);
      const response = await f.gateway()(postChat(body));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(body);
    }
  }
});

const invalidReasoningControls: { name: string; controls: Record<string, unknown> }[] = [
  { name: "an invalid effort", controls: { reasoning_effort: "ultra" } },
  { name: "a null effort", controls: { reasoning_effort: null } },
  {
    name: "an invalid nested effort",
    controls: { chat_template_kwargs: { reasoning_effort: "ultra" } },
  },
  {
    name: "a null nested effort",
    controls: { chat_template_kwargs: { reasoning_effort: null } },
  },
  { name: "non-object kwargs", controls: { chat_template_kwargs: "low" } },
  { name: "an unknown kwargs key", controls: { chat_template_kwargs: { foo: 1 } } },
  {
    name: "non-boolean thinking",
    controls: { chat_template_kwargs: { enable_thinking: "false" } },
  },
  { name: "null thinking", controls: { chat_template_kwargs: { enable_thinking: null } } },
];

test.each(invalidReasoningControls)(
  "rejects $name in text and function-tools chats before activation",
  async ({ controls }) => {
    for (const tools of [false, true]) {
      const f = fixture();
      const response = await f.gateway()(postChat(reasoningChatBody(controls, tools)));
      expect(response.status).toBe(400);
      expect(await code(response)).toBe("unsupported_managed_chat");
      expect(f.calls).toEqual([]);
    }
  },
);

test("rejects an unknown top-level text chat key before activation", async () => {
  const f = fixture();
  const response = await f.gateway()(
    postChat(
      JSON.stringify({
        model: alpha.alias,
        messages: [{ role: "user", content: "hello" }],
        logprobs: true,
      }),
    ),
  );
  expect(response.status).toBe(400);
  expect(await code(response)).toBe("unsupported_managed_chat");
  expect(f.calls).toEqual([]);
});

test("accepts the Pi ACP first turn and forwards ordered text parts unchanged", async () => {
  const f = fixture();
  const body = JSON.stringify(piAcpChat);
  const response = await f.gateway()(postChat(body));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
  expect(f.calls).toEqual(["switch:alpha", "listed:alpha-id", "chat"]);
});

test("accepts a Pi ACP follow-up with text parts in user, assistant and tool-result messages", async () => {
  const f = fixture();
  const body = JSON.stringify({
    ...piAcpChat,
    messages: [
      ...piAcpChat.messages,
      {
        role: "assistant",
        content: [textPart("I’ll read it.")],
        tool_calls: [
          {
            id: "read_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"sample.txt"}' },
          },
        ],
      },
      { role: "tool", content: [textPart("sample\n")], tool_call_id: "read_1" },
      { role: "user", content: [textPart("Repeat the sample.")] },
    ],
  });
  const response = await f.gateway()(postChat(body));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
});

test("accepts plain text chat without tools when the content is in parts", async () => {
  const f = fixture();
  const body = JSON.stringify({ model: alpha.alias, messages: piAcpChat.messages });
  const response = await f.gateway()(postChat(body));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
});

test.each([
  { type: "image_url", image_url: { url: "https://image.invalid/sample" } },
  { type: "input_audio", input_audio: { data: "AA==", format: "wav" } },
  { type: "unknown", text: "unsupported" },
  { type: "text", text: "supported", metadata: "unexpected" },
  { type: "text", text: 123 },
])("rejects unsupported Pi ACP content before activation (%j)", async (part) => {
  const f = fixture();
  const response = await f.gateway()(
    postChat(
      JSON.stringify({
        ...piAcpChat,
        messages: [{ role: "user", content: [textPart("Read this."), part] }],
      }),
    ),
  );
  expect(response.status).toBe(400);
  expect(await code(response)).toBe("unsupported_managed_chat");
  expect(f.calls).toEqual([]);
});

test.each([0, 257])("rejects an out-of-range text-part count (%i)", async (length) => {
  const f = fixture();
  const response = await f.gateway()(
    postChat(
      JSON.stringify({
        ...piAcpChat,
        messages: [{ role: "user", content: Array.from({ length }, () => textPart("a")) }],
      }),
    ),
  );
  expect(response.status).toBe(400);
  expect(f.calls).toEqual([]);
});

function handoffBusy(): ResidencyApplyProfileResult {
  return result({
    ok: false,
    outcome: "busy",
    refusal: {
      reason: "NodeBusy",
      detail: "incumbent handoff drain has not settled",
      retryAfterMs: 1,
    },
  });
}

test("parks an exact handoff refusal and serves the incumbent's next turn during reconsideration", async () => {
  const reconsidered = Promise.withResolvers<boolean>();
  const incumbentFinished = Promise.withResolvers<boolean>();
  let attempts = 0;
  const f = fixture({
    async apply() {
      attempts += 1;
      if (attempts === 1) return handoffBusy();
      reconsidered.resolve(true);
      await incumbentFinished.promise;
      f.setState(selected(alpha.profile, alpha.workload));
      return result({ operationId: "qualified-switch-operation" });
    },
    async chat(req) {
      const body = await req.text();
      const alias = (JSON.parse(body) as { model: string }).model;
      f.calls.push(`forward:${alias}`);
      if (alias === beta.alias) incumbentFinished.resolve(true);
      return new Response(body, {
        headers: { "x-original-header": req.headers.get("x-original-header") ?? "" },
      });
    },
  });
  const capture = createManagedProfileParkingCapture(8);
  const gateway = createManagedProfileDemandGateway({
    bindings: [alpha, beta],
    ownerFor: () => f.owner,
    fallback: () => new Response(null, { status: 418 }),
    limits: { busyRetryWaitMs: 4_000 },
    observeParking: capture.observeParking,
  });
  const original = JSON.stringify(piAcpChat, null, 2);
  const queued = gateway(
    new Request(request().url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-original-header": "untouched" },
      body: original,
    }),
  );
  const advanced = await Promise.race([
    reconsidered.promise.then(() => "reconsidered"),
    queued.then((response) => response.status),
  ]);
  expect(advanced).toBe("reconsidered");
  expect(f.calls).toEqual([]);
  const incumbent = await gateway(request(beta.alias));
  expect(incumbent.status).toBe(200);
  const response = await queued;
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(original);
  expect(response.headers.get("x-original-header")).toBe("untouched");
  expect(f.calls.filter((call) => call.startsWith("forward:"))).toEqual([
    "forward:beta-id",
    "forward:alpha-id",
  ]);
  expect(attempts).toBe(2);
  const events = capture.snapshot().events;
  expect(events.map(({ kind }) => kind)).toEqual(["park", "retry", "leave"]);
  expect(events[0]).toMatchObject({ ownerAttempt: { selectedProfile: beta.profile } });
  expect(events[2]).toMatchObject({
    outcome: "activated",
    ownerAttempt: { selectedProfile: beta.profile, operationId: "qualified-switch-operation" },
  });
});

test("the opt-in park cap is per owner and client cancellation releases its slot", async () => {
  const attempted = Promise.withResolvers<boolean>();
  let alphaAttempts = 0;
  let canSwitch = false;
  const f = fixture({
    apply: () => {
      alphaAttempts += 1;
      attempted.resolve(true);
      if (!canSwitch) return Promise.resolve(handoffBusy());
      f.setState(selected(alpha.profile, alpha.workload));
      return Promise.resolve(result());
    },
  });
  const z13 = fixture();
  z13.setState({ ...selected(gamma.profile, gamma.workload), ownerNodeId: gamma.ownerNodeId });
  const gateway = createManagedProfileDemandGateway({
    bindings: [alpha, beta, gamma],
    ownerFor: (id) => (id === "mac" ? f.owner : z13.owner),
    fallback: () => new Response(null, { status: 418 }),
    limits: { maxWaitingPerOwner: 1, busyRetryWaitMs: 4_000 },
  });
  const aborter = new AbortController();
  const pending = gateway(request(alpha.alias, aborter.signal));
  await attempted.promise;
  expect((await gateway(request(gamma.alias))).status).toBe(200);
  expect((await gateway(request())).status).toBe(429);
  expect(alphaAttempts).toBe(2);
  aborter.abort();
  expect((await pending).status).toBe(499);
  canSwitch = true;
  expect((await gateway(request())).status).toBe(200);
  expect(alphaAttempts).toBe(3);
  expect(f.calls.filter((call) => call === "chat")).toHaveLength(1);
});

test("records parked cancellation without changing owner calls or the client result", async () => {
  const attempted = Promise.withResolvers<boolean>();
  const observed: ManagedProfileParkingEvent[] = [];
  const f = fixture({
    apply: () => {
      f.calls.push("apply");
      attempted.resolve(true);
      return Promise.resolve(handoffBusy());
    },
  });
  const gateway = createManagedProfileDemandGateway({
    bindings: [alpha, beta],
    ownerFor: () => f.owner,
    fallback: () => new Response(null, { status: 418 }),
    limits: { busyRetryWaitMs: 4_000 },
    observeParking: (event) => {
      observed.push(event);
    },
  });
  const aborter = new AbortController();
  const pending = gateway(request(alpha.alias, aborter.signal));
  await attempted.promise;
  await Bun.sleep(0);
  aborter.abort();
  expect((await pending).status).toBe(499);
  expect(f.calls).toEqual(["apply"]);
  expect(observed.map(({ kind }) => kind)).toEqual(["park", "leave"]);
  const [park, leave] = observed;
  expect(park).toMatchObject({
    requestId: 1,
    ownerNodeId: alpha.ownerNodeId,
    profile: alpha.profile,
  });
  expect(leave).toMatchObject({ requestId: 1, outcome: "cancelled" });
  if (park?.kind !== "park") throw new Error("missing park observation");
  expect(park.arrivedAtMs).toBeLessThanOrEqual(park.atMs);
  expect(park.parkDeadlineMs).toBe(park.atMs + 4_000);
});

test("records repeated busy retries under the original deadline with an isolated observer", async () => {
  const trace: ManagedProfileParkingEvent[] = [];
  const f = fixture({
    apply: () => {
      f.calls.push("apply");
      return Promise.resolve(handoffBusy());
    },
  });
  const gateway = createManagedProfileDemandGateway({
    bindings: [alpha, beta],
    ownerFor: () => f.owner,
    fallback: () => new Response(null, { status: 418 }),
    limits: { busyRetryWaitMs: 2_700 },
    observeParking: (event) => {
      trace.push(event);
      throw new Error("observer unavailable");
    },
  });
  const response = await gateway(request());
  expect(response.status).toBe(429);
  expect(await code(response)).toBe("managed_profile_busy");
  expect(f.calls).toEqual(["apply", "apply", "apply"]);
  expect(trace.map(({ kind }) => kind)).toEqual(["park", "retry", "retry", "leave"]);
  const [park, first, second, leave] = trace;
  if (park?.kind !== "park" || first?.kind !== "retry" || second?.kind !== "retry") {
    throw new Error("missing retry observations");
  }
  expect(trace.every(({ requestId }) => requestId === park.requestId)).toBe(true);
  expect(park.ownerAttempt?.selectedProfile).toBe(beta.profile);
  const attempt = park.ownerAttempt;
  if (attempt === undefined) throw new Error("missing owner attempt");
  expect(attempt.ownerStatusAtMs).toBeGreaterThanOrEqual(park.arrivedAtMs);
  expect(attempt.applyStartedAtMs).toBeGreaterThanOrEqual(attempt.ownerStatusAtMs);
  expect(attempt.applySettledAtMs).toBeGreaterThanOrEqual(attempt.applyStartedAtMs);
  expect(attempt.applySettledAtMs).toBeLessThanOrEqual(park.atMs);
  expect(leave).toMatchObject({ ownerAttempt: { selectedProfile: beta.profile } });
  expect(first.atMs).toBeLessThan(second.atMs);
  expect(second.atMs).toBeLessThan(park.parkDeadlineMs);
  expect(leave).toMatchObject({ outcome: "expired" });
}, 6_000);

test("expiration while parked returns the last busy response and starts no new activation", async () => {
  const f = fixture({
    apply: () => {
      f.calls.push("apply");
      return Promise.resolve(handoffBusy());
    },
  });
  const response = await f.gateway({ busyRetryWaitMs: 25 })(request());
  expect(response.status).toBe(429);
  expect(await code(response)).toBe("managed_profile_busy");
  expect(f.calls).toEqual(["apply"]);
});

test("the retry option is disabled by default", async () => {
  const f = fixture({
    apply: () => {
      f.calls.push("apply");
      return Promise.resolve(handoffBusy());
    },
  });
  const response = await f.gateway()(request());
  expect(response.status).toBe(429);
  expect(await code(response)).toBe("managed_profile_busy");
  expect(f.calls).toEqual(["apply"]);
});

const nonRetryable: { name: string; reply: () => ResidencyApplyProfileResult }[] = [
  { name: "operation", reply: () => ({ ...handoffBusy(), operationId: "known-operation" }) },
  {
    name: "in-flight",
    reply: () => ({ ...handoffBusy(), inFlightOperationId: "active-operation" }),
  },
  {
    name: "busy operation",
    reply: () => ({
      ...handoffBusy(),
      busy: { reason: "Busy", node: "mac", operationId: "active", detail: "busy" },
    }),
  },
  { name: "controller", reply: () => ({ ...handoffBusy(), controllerPid: 101 }) },
  { name: "stale source", reply: () => ({ ...handoffBusy(), from: "stale-incumbent" }) },
  {
    name: "failed drain",
    reply: () => ({
      ...handoffBusy(),
      outcome: "failed",
      steps: [{ action: "drain", workload: beta.workload, status: "failed" }],
    }),
  },
  {
    name: "profile selection changed",
    reply: () => ({
      ...handoffBusy(),
      refusal: { reason: "ProfileSelectionChanged", detail: "changed" },
    }),
  },
];

test.each(nonRetryable)(
  "the opted-in gateway refuses ambiguous parked retry ($name)",
  async ({ reply }) => {
    const f = fixture({
      apply: () => {
        f.calls.push("apply");
        return Promise.resolve(reply());
      },
    });
    const response = await f.gateway({ busyRetryWaitMs: 1_500 })(request());
    expect(response.status).toBe(429);
    expect(await code(response)).toBe("managed_profile_busy");
    expect(f.calls).toEqual(["apply"]);
  },
);

test("an engine 429 with identical error bytes passes through exactly once", async () => {
  const body = JSON.stringify({
    error: { code: "managed_profile_busy", type: "overloaded_error" },
  });
  const f = fixture({
    chat(req) {
      f.calls.push("forward");
      expect(req.signal.aborted).toBe(false);
      return Promise.resolve(new Response(body, { status: 429, headers: { "retry-after": "1" } }));
    },
  });
  const response = await f.gateway({ busyRetryWaitMs: 1_500 })(request(beta.alias));
  expect(response.status).toBe(429);
  expect(await response.text()).toBe(body);
  expect(f.calls).toEqual(["listed:beta-id", "forward"]);
});

test("an unknown wet operation from a parked request does not get resubmitted", async () => {
  let attempts = 0;
  const f = fixture({
    apply() {
      attempts += 1;
      if (attempts === 1) return Promise.resolve(handoffBusy());
      return Promise.reject(new Error("lost result of wet operation"));
    },
  });
  const response = await f.gateway({ busyRetryWaitMs: 2_500 })(request());
  expect(response.status).toBe(503);
  expect(await code(response)).toBe("managed_profile_unverified");
  expect(attempts).toBe(2);
  expect(f.calls).toHaveLength(0);
});

test("validates the opt-in retry window independently of the existing activation limit", () => {
  const f = fixture();
  for (const busyRetryWaitMs of [0, 1.5, 240_001]) {
    expect(() => f.gateway({ busyRetryWaitMs })).toThrow(RangeError);
  }
  expect(() => f.gateway({ busyRetryWaitMs: 240_000 })).not.toThrow();
});

test("a parked request does not let a competing incumbent turn through an actual cold switch", async () => {
  const switching = Promise.withResolvers<boolean>();
  const opened = Promise.withResolvers<boolean>();
  let attempts = 0;
  const f = fixture({
    async apply() {
      attempts += 1;
      if (attempts === 1) return handoffBusy();
      f.setState({ ...selected(beta.profile, beta.workload), profile: { kind: "switching" } });
      switching.resolve(true);
      await opened.promise;
      f.setState(selected(alpha.profile, alpha.workload));
      return result();
    },
  });
  const gateway = f.gateway({ busyRetryWaitMs: 4_000 });
  const queued = gateway(request());
  await switching.promise;
  const competing = await gateway(request(beta.alias));
  expect(competing.status).toBe(429);
  expect(await code(competing)).toBe("managed_profile_busy");
  expect(f.calls).toEqual([]);
  opened.resolve(true);
  expect((await queued).status).toBe(200);
  expect(attempts).toBe(2);
});

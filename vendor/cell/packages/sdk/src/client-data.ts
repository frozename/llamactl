import {
  type DataPlaneVerb,
  ExecRequestSchema,
  HelloRequestSchema,
  PrepareRequestSchema,
  PrepareResponseSchema,
  SignalRequestSchema,
  SignalResponseSchema,
  SyncApplyRequestSchema,
  SyncApplyResponseSchema,
  SyncPlanRequestSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import { execReply, type SshReply, structured, structuredLine } from "./client-ssh-reply.js";
import { maxLineBytes } from "./client-stream.js";

export type DataHeader = { verb: DataPlaneVerb; execToken: string; args: unknown };
export type DataBody = { archive: AsyncIterable<Uint8Array>; bytes: number };
export type DataSend = (
  request: DataHeader,
  body?: DataBody,
  exec?: { outputMaxBytes: number; timeoutS: number },
) => Promise<SshReply>;

const encoder = new TextEncoder();

export function encodeHeader(request: DataHeader): Uint8Array {
  const header = encoder.encode(JSON.stringify(request) + "\n");
  if (header.length > maxLineBytes + 1) throw new DeferError("client_error");
  return header;
}

export function replyCap(exec?: { outputMaxBytes: number }): number {
  return exec === undefined ? maxLineBytes + 1 : 2 * exec.outputMaxBytes + 65536;
}

export function checked<T>(schema: { parse(value: unknown): T }, request: unknown): T {
  try {
    return schema.parse(request);
  } catch {
    throw new DeferError("client_error");
  }
}

type DataTransport = Awaited<ReturnType<RunClientDependencies["connect"]>>;

export function dataTransport(send: DataSend): DataTransport {
  let plan: { id: string; count: number } | undefined;
  return {
    async hello(input): ReturnType<DataTransport["hello"]> {
      return structuredLine(await send(checked(HelloRequestSchema, input)));
    },
    async syncPlan(input): ReturnType<DataTransport["syncPlan"]> {
      const result = structured(
        await send(checked(SyncPlanRequestSchema, input)),
        SyncPlanResponseSchema,
      );
      plan = { id: result.planId, count: result.need.length };
      return result;
    },
    async syncApply(input, archive): ReturnType<DataTransport["syncApply"]> {
      const request = checked(SyncApplyRequestSchema, input);
      const { bytes, planId } = request.args;
      const result = structured(await send(request, { archive, bytes }), SyncApplyResponseSchema);
      if (result.bytes !== bytes || (plan?.id === planId && result.applied !== plan.count)) {
        throw new DeferError("transport");
      }
    },
    async prepare(input): ReturnType<DataTransport["prepare"]> {
      return structured(await send(checked(PrepareRequestSchema, input)), PrepareResponseSchema);
    },
    async signal(input): ReturnType<DataTransport["signal"]> {
      structured(await send(checked(SignalRequestSchema, input)), SignalResponseSchema);
    },
    async exec(input): ReturnType<DataTransport["exec"]> {
      const request = checked(ExecRequestSchema, input);
      return execReply(await send(request, undefined, request.args), request);
    },
  };
}

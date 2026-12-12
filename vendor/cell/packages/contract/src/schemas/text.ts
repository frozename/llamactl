import { z } from "zod";

export function hasCliPrefix(value: string): boolean {
  return ["llamactl sandbox: ", "sandbox-exec: ", "testhost-run: ", "testhost-exec: "].some(
    (prefix) => value.startsWith(prefix),
  );
}

function isMarkerSafeAscii(value: string): boolean {
  return !/[^ -~]/u.test(value) && !value.includes("@@");
}

export const Identifier = z.string().min(1).max(128).refine(isMarkerSafeAscii);
export const OpaqueCursor = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const DisplayText = z.string().max(256).refine(isMarkerSafeAscii);

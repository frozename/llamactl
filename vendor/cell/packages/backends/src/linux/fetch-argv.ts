import type { Resources } from "@cell/contract";

import { isAbsolute } from "node:path";

import { dependencyMemberPath, sandboxHardeningArgs } from "./paths.js";
import { isDigestImage, isSafeId } from "./validation.js";

export const FETCH_UNIT_PREFIX = "cell.fetch-";

export function fetchUnitName(leaseId: string): string {
  if (!isSafeId(leaseId)) throw new Error("invalid lease id");
  return FETCH_UNIT_PREFIX + leaseId;
}

export function safeFetchBind(path: string): boolean {
  return isAbsolute(path) && dependencyMemberPath(path.slice(1));
}

export function podmanFetchArgv(args: {
  readonly leaseId: string;
  readonly image: string;
  readonly limits: Resources;
  readonly staging: string;
  readonly control: string;
  readonly cgroupParent?: string | undefined;
}): string[] {
  if (!isDigestImage(args.image)) throw new Error("invalid dependency fetch image");
  if (!safeFetchBind(args.staging) || !safeFetchBind(args.control))
    throw new Error("unsafe dependency fetch bind source");
  return [
    "create",
    "--name",
    fetchUnitName(args.leaseId),
    ...sandboxHardeningArgs({ ...args, entrypoint: '["bun","/cell/ctl/driver.js"]' }),
    "--env",
    "BUN_INSTALL_CACHE_DIR=/cell/cache",
    "--env",
    "HTTP_PROXY=http://127.0.0.1:3128",
    "--env",
    "HTTPS_PROXY=http://127.0.0.1:3128",
    "--env",
    "NO_PROXY=",
    "--env",
    "DO_NOT_TRACK=1",
    "--volume",
    args.staging + "/tree:/work:U,nosuid,nodev,noexec",
    "--volume",
    args.staging + "/cache:/cell/cache:U,nosuid,nodev,noexec",
    "--volume",
    args.control + ":/cell/ctl:ro,nosuid,nodev,noexec",
    "--workdir",
    "/work",
    "--",
    args.image,
  ];
}

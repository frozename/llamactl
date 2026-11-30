// Part of #335 — pins the request-capture store: private-database guards,
// retention expiry, the newest-fifty row cap and ordering, and the
// captureResponse branches. Every case runs in-process; no sockets, no engines.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type CapturedRequest,
  captureResponse,
  findCapture,
  listCaptures,
  pruneCaptures,
  storeCapture,
} from "../../src/request-capture/store.js";
import safeFs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const CAPTURE_ENV = "LLAMACTL_REQUEST_CAPTURE_FILE";
const T0 = 1_800_000_000_000;
const RETENTION_MS = 15 * 60_000;

let dir = "";
let file = "";
let savedCapture: string | undefined;

beforeEach(() => {
  savedCapture = process.env[CAPTURE_ENV];
  dir = mkdtempSync(join(tmpdir(), "llamactl-capture-store-"));
  file = join(dir, "capture.sqlite");
});

afterEach(() => {
  if (savedCapture === undefined) {
    Reflect.deleteProperty(process.env, CAPTURE_ENV);
  } else {
    process.env[CAPTURE_ENV] = savedCapture;
  }
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const id = (value: number): string => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;

const A = id(1);
const B = id(2);
const X = id(3);
const Y = id(4);

function rec(captureId: string, at: number): CapturedRequest {
  return {
    id: captureId,
    at,
    path: "/v1/chat/completions",
    model: "fixture",
    status: 200,
    durationMs: 5,
    firstByteMs: null,
    cancelled: false,
    truncated: false,
    request: {},
    response: {},
  };
}

async function expectCaptureJson(response: Response, status: number, body: unknown): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(body);
  expect(response.headers.get("cache-control")).toBe("no-store");
}

describe("retention", () => {
  test("a capture is listed until its exact expiry and then disappears", () => {
    storeCapture(file, rec(A, T0), T0);

    expect(listCaptures(file, T0 + RETENTION_MS - 1)).toEqual([
      {
        id: A,
        at: T0,
        path: "/v1/chat/completions",
        model: "fixture",
        status: 200,
        durationMs: 5,
      },
    ]);
    expect(listCaptures(file, T0 + RETENTION_MS)).toEqual([]);
  });

  test("a capture is found until its exact expiry and then is not", () => {
    storeCapture(file, rec(A, T0), T0);

    expect(findCapture(file, A, T0 + RETENTION_MS - 1)).toEqual(rec(A, T0));
    expect(findCapture(file, A, T0 + RETENTION_MS)).toBeNull();
  });

  test("inserting a newer capture physically prunes one that has just expired", () => {
    storeCapture(file, rec(A, T0), T0);
    storeCapture(file, rec(B, T0 + RETENTION_MS), T0 + RETENTION_MS);

    expect(listCaptures(file, T0).map((row) => row.id)).toEqual([B]);
    expect(findCapture(file, A, T0)).toBeNull();
  });

  test("pruneCaptures removes a capture at its exact expiry", () => {
    storeCapture(file, rec(A, T0), T0);

    pruneCaptures(file, T0 + RETENTION_MS);

    expect(findCapture(file, A, T0)).toBeNull();
  });
});

describe("order and row cap", () => {
  test("the store keeps the newest fifty rows in descending insertion order", () => {
    for (let index = 0; index <= 50; index += 1) {
      storeCapture(file, rec(id(index), T0 + index), T0 + index);
    }

    const rows = listCaptures(file, T0);
    expect(rows).toHaveLength(50);
    expect(rows.map((row) => row.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => id(50 - index)),
    );
    expect(findCapture(file, id(0), T0)).toBeNull();
    expect(findCapture(file, id(50), T0)).toEqual(rec(id(50), T0 + 50));
  });

  test("rows with the same expiry are ordered by descending rowid", () => {
    storeCapture(file, rec(X, T0), T0);
    storeCapture(file, rec(Y, T0), T0);

    expect(listCaptures(file, T0).map((row) => row.id)).toEqual([Y, X]);
  });
});

describe("private database guards", () => {
  test("a relative capture path is refused", () => {
    expect(() => listCaptures("relative/capture.sqlite", T0)).toThrow(
      "Capture file must use an absolute path",
    );
  });

  test("a capture directory readable by a group is refused", () => {
    chmodSync(dir, 0o750);

    expect(() => listCaptures(join(dir, "c.sqlite"), T0)).toThrow(
      "Capture directory must be private",
    );
  });

  test("a capture directory reached through a symlink is refused because it is not a directory", () => {
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    chmodSync(real, 0o700);
    const alias = join(dir, "alias");
    // Create the link under a private umask. macOS derives a symlink's own mode
    // from the umask, so the link is 0o700 and the owner and 0o077 checks pass:
    // only isDirectory() can refuse it. Linux pins symlink modes at 0o777, so
    // there the mode check also fires and this case cannot isolate that branch.
    const savedUmask = process.umask(0o077);
    try {
      symlinkSync(real, alias);
    } finally {
      process.umask(savedUmask);
    }
    const link = safeFs.lstatSync(alias);
    expect(link.isSymbolicLink()).toBe(true);
    expect(link.isDirectory()).toBe(false);
    expect(link.uid).toBe(process.getuid?.() ?? -1);
    if (process.platform === "darwin") expect(link.mode & 0o077).toBe(0);

    expect(() => listCaptures(join(alias, "c.sqlite"), T0)).toThrow(
      "Capture directory must be private",
    );
  });

  test("a capture file readable by others is refused", () => {
    writeFileSync(file, "");
    chmodSync(file, 0o644);

    expect(() => listCaptures(file, T0)).toThrow("Capture file must be private");
  });

  test("a capture file readable only by others is refused", () => {
    writeFileSync(file, "");
    chmodSync(file, 0o604);

    expect(() => listCaptures(file, T0)).toThrow("Capture file must be private");
  });

  test("a capture file readable only by its group is refused", () => {
    writeFileSync(file, "");
    chmodSync(file, 0o640);

    expect(() => listCaptures(file, T0)).toThrow("Capture file must be private");
  });

  test("a capture file with a hard-link twin is refused", () => {
    storeCapture(file, rec(A, T0), T0);
    safeFs.linkSync(file, join(dir, "twin.sqlite"));

    expect(() => listCaptures(file, T0)).toThrow("Capture file must be private");
  });

  test("a symlinked capture file is not opened or written through", () => {
    const target = join(dir, "target.sqlite");
    writeFileSync(target, "");
    chmodSync(target, 0o600);
    symlinkSync(target, file);

    expect(() => {
      storeCapture(file, rec(A, T0), T0);
    }).toThrow();
    expect(readFileSync(target).byteLength).toBe(0);
  });
});

describe("captureResponse", () => {
  test("reports capture as disabled when the environment variable is deleted", async () => {
    Reflect.deleteProperty(process.env, CAPTURE_ENV);

    await expectCaptureJson(captureResponse(), 200, { enabled: false, requests: [] });
  });

  test("reports capture as disabled when the environment variable is empty", async () => {
    process.env[CAPTURE_ENV] = "";

    await expectCaptureJson(captureResponse(), 200, { enabled: false, requests: [] });
  });

  test("reports an unknown request when capture is disabled", async () => {
    Reflect.deleteProperty(process.env, CAPTURE_ENV);

    await expectCaptureJson(captureResponse(A), 404, { error: "request_not_found" });
  });

  test("reports capture as unavailable for a list or detail when the path is relative", async () => {
    process.env[CAPTURE_ENV] = "relative.sqlite";

    await expectCaptureJson(captureResponse(), 503, { error: "capture_unavailable" });
    await expectCaptureJson(captureResponse(A), 503, { error: "capture_unavailable" });
  });

  test("lists and returns a live capture using the default store clock", async () => {
    process.env[CAPTURE_ENV] = file;
    const stored = rec(A, T0);
    storeCapture(file, stored);

    const list = captureResponse();
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const listBody = (await list.json()) as { enabled: boolean; requests: { id: string }[] };
    expect(listBody.enabled).toBe(true);
    expect(listBody.requests.map((row) => row.id)).toEqual([A]);

    await expectCaptureJson(captureResponse(A), 200, stored);
  });
});

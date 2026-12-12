interface Destination {
  readonly host: string;
  readonly port: number;
}

type Plan =
  | { readonly status: 400 | 403 | 405 }
  | { readonly status: 200; readonly destination: Destination; readonly request?: string };

const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
function hasControl(value: string, allowTab = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 32 && !(allowTab && code === 9)) || code === 127) return true;
  }
  return false;
}
const hopHeaders = new Set([
  "authorization",
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parseHeaders(lines: readonly string[]): [string, string][] | undefined {
  const headers: [string, string][] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1);
    if (colon < 1 || !token.test(key) || hasControl(value, true)) return undefined;
    headers.push([key.toLowerCase(), value.replaceAll(/^[ \t]+|[ \t]+$/gu, "")]);
  }
  return headers;
}

function hostname(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

function connectPlan(authority: string, origins: ReadonlySet<string>): Plan {
  const field = /^(?:\[[0-9a-f:.]+\]|[^:[\]@/?#\\]+):([0-9]+)$/iu.exec(authority)?.[1];
  const port = Number(field);
  if (field === undefined || port < 1 || port > 65_535) return { status: 400 };
  const url = URL.parse("https://" + authority);
  if (url?.username !== "" || url.password !== "") return { status: 400 };
  if (!origins.has(url.origin)) return { status: 403 };
  return { status: 200, destination: { host: hostname(url), port } };
}

function originRequest(method: string, url: URL, headers: readonly [string, string][]): string {
  const connectionTokens = new Set(
    headers
      .filter(([key]) => key === "connection")
      .flatMap(([, value]) =>
        value
          .toLowerCase()
          .split(",")
          .map((part) => part.trim()),
      ),
  );
  const forwarded = headers
    .filter(
      ([key]) => !hopHeaders.has(key) && !key.startsWith("proxy-") && !connectionTokens.has(key),
    )
    .map(([key, value]) => key + ": " + value);
  return [
    method + " " + url.pathname + url.search + " HTTP/1.1",
    "Host: " + url.host,
    ...forwarded,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
}

function hasBody(headers: readonly [string, string][]): boolean {
  return headers.some(
    ([key, value]) =>
      key === "transfer-encoding" || (key === "content-length" && !/^0+$/u.test(value)),
  );
}

function plainHttpPlan(
  method: string,
  target: string,
  headers: readonly [string, string][],
  origins: ReadonlySet<string>,
): Plan {
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(target)) return { status: 405 };
  const url = URL.parse(target);
  if (url === null || /[#\\]/u.test(target)) return { status: 400 };
  const authority = target.slice(target.indexOf("://") + 3).split(/[/?]/u)[0];
  if (url.protocol !== "http:" || authority?.includes("@") === true || !origins.has(url.origin))
    return { status: 403 };
  if (hasBody(headers)) return { status: 400 };
  return {
    status: 200,
    destination: { host: hostname(url), port: Number(url.port || "80") },
    request: originRequest(method, url, headers),
  };
}

export function registryProxyPlan(head: string, origins: ReadonlySet<string>): Plan {
  const [line = "", ...lines] = head.split("\r\n");
  if (hasControl(line)) return { status: 400 };
  const match = /^([^ ]+) ([^ ]+) HTTP\/1\.1$/u.exec(line);
  const [, method, target] = match ?? [];
  if (method === undefined || target === undefined || !token.test(method)) return { status: 400 };
  const headers = parseHeaders(lines);
  if (headers === undefined) return { status: 400 };
  if (method === "CONNECT") return connectPlan(target, origins);
  if (method !== "GET" && method !== "HEAD") return { status: 405 };
  return plainHttpPlan(method, target, headers, origins);
}

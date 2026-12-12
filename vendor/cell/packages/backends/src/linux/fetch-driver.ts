import type { RegistryConfig } from "@cell/executor";

export const FETCH_DRIVER_START_FAILED = 86;

export function fetchDriverSource(): string {
  return `import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

const startFailed = () => process.exit(86);
const bridge = createServer({ allowHalfOpen: true }, (tcp) => {
  const unix = connect({ path: "/cell/ctl/proxy.sock", allowHalfOpen: true });
  const destroy = () => {
    tcp.destroy();
    unix.destroy();
  };
  tcp.on("error", destroy);
  unix.on("error", destroy);
  tcp.pipe(unix).pipe(tcp);
});
bridge.on("error", startFailed);
bridge.listen(3128, "127.0.0.1", () => {
  let child;
  try {
    child = spawn(process.execPath, [
      "install", "--frozen-lockfile", "--ignore-scripts", "--config=/cell/ctl/bunfig.toml",
      "--backend=copyfile", "--no-progress", "--no-summary",
    ], {
      cwd: "/work",
      env: {
        HOME: "/home/sandbox",
        BUN_INSTALL_CACHE_DIR: "/cell/cache",
        HTTP_PROXY: "http://127.0.0.1:3128",
        HTTPS_PROXY: "http://127.0.0.1:3128",
        NO_PROXY: "",
        DO_NOT_TRACK: "1",
        PATH: "/usr/local/bin:/usr/bin:/bin",
      },
      stdio: ["ignore", "inherit", "inherit"],
    });
  } catch {
    startFailed();
  }
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.once("error", startFailed);
  child.once("exit", (code) => process.exit(code ?? 1));
});
`;
}

function registryHref(value: string): string {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error("Invalid registry URL");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return JSON.stringify(url.href);
}

export function fetchBunfig(registry: RegistryConfig): string {
  const lines = ["[install]", "registry = " + registryHref(registry.default)];
  const scopes = Object.entries(registry.scopes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (scopes.length > 0) {
    lines.push("", "[install.scopes]");
    for (const [scope, url] of scopes)
      lines.push(JSON.stringify(scope) + " = " + registryHref(url));
  }
  return lines.join("\n") + "\n";
}

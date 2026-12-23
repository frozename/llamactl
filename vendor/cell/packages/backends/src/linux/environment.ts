export const INVOCATION_ENVIRONMENT_NAME = "SANDBOX_INVOCATION";

// The Podman client process keeps a minimal environment: an allowlisted name that
// Podman, containers/storage, the Go runtime, a supervisor or the shell reads on
// the host would let a client reshape service behaviour.
const RESERVED_ENV = new Set([
  // Shell and process-launch context.
  "BASH_ENV",
  "ENV",
  "HOME",
  "IFS",
  "PATH",
  "SHELL",
  "TMPDIR",
  // Podman, containers and DBus configuration.
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "CONTAINERS_STORAGE_CONF",
  "DBUS_SESSION_BUS_ADDRESS",
  "DOCKER_HOST",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  // Storage driver and registry settings containers/storage honours.
  "STORAGE_OPTS",
  "STORAGE_DRIVER",
  "REGISTRIES_CONFIG_PATH",
  "REGISTRY_AUTH_FILE",
  // Docker-compatible configuration shared libraries honour.
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  // TLS roots and proxy routing a client could redirect.
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
  // Go runtime knobs: Podman and its helpers are Go binaries.
  "GODEBUG",
  "GOMAXPROCS",
  "GOGC",
  "GOMEMLIMIT",
  "GOTRACEBACK",
  // Locale, identity and supervisor notification channels.
  "TZ",
  "LANG",
  "LANGUAGE",
  "USER",
  "LOGNAME",
  "NOTIFY_SOCKET",
  "LISTEN_FDS",
  "LISTEN_PID",
  "TERM",
  INVOCATION_ENVIRONMENT_NAME,
]);

const HOST_AFFECTING_PREFIXES = [
  "LD_",
  "DYLD_",
  "XDG_",
  "CONTAINERS_",
  "CONTAINER_",
  "PODMAN_",
  "DBUS_",
  "BUILDAH_",
  "STORAGE_",
  "REGISTRY_",
  "LC_",
  "SYSTEMD_",
  "OTEL_",
];

export function isAllowedCommandEnvironment(
  environment: Readonly<Record<string, string>>,
  allowlist: ReadonlySet<string>,
): boolean {
  // Values travel by env file: a line break would write extra assignments or a
  // bare NAME line that imports a host variable.
  return Object.entries(environment).every(
    ([key, value]) =>
      allowlist.has(key) &&
      !isHostAffectingEnvironmentKey(key) &&
      !key.includes("\0") &&
      !value.includes("\0") &&
      !value.includes("\n") &&
      !value.includes("\r"),
  );
}

export function isHostAffectingEnvironmentKey(key: string): boolean {
  return RESERVED_ENV.has(key) || HOST_AFFECTING_PREFIXES.some((prefix) => key.startsWith(prefix));
}

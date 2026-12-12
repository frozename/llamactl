// Lifetime guard for fake engine fixtures (#335).
//
// Fake llama-server / rpc-server / systemd-run stand-ins are spawned detached,
// in their own session, so they deliberately outlive whatever launched them.
// Their teardown lives in bun's afterAll/afterEach hooks, which never run when
// the test runner itself is killed from outside (a `timeout` wrapper, a
// mutation gate, an agent session teardown, SIGKILL under load). Each such run
// used to orphan every fake it had started, forever.
//
// These helpers give each fake a watchdog tied to the bun test runner pid (the
// owner), never to the process that launched it: the survival tests kill that
// launcher on purpose, and the engine must outlive it. A fake exits once the
// owner is gone, or after a bounded lifetime, whichever comes first.
//
// Values are baked into the generated script literally. Launch paths often
// build a fresh env dict (baseEnv(), scoped.env), so an inherited variable
// would not reliably reach the fake. The names avoid the LLAMACTL_ prefix on
// purpose: new LLAMACTL_* reads are policed by worker-rpc-install.test.ts.

export const FAKE_OWNER_ENV = "FAKE_ENGINE_OWNER_PID";
export const FAKE_MAX_LIFETIME_ENV = "FAKE_ENGINE_MAX_LIFETIME_MS";
export const DEFAULT_MAX_LIFETIME_MS = 10 * 60_000;

/** The lifetime bound for fakes started by this runner, in milliseconds. */
export function fakeMaxLifetimeMs(): number {
  const raw = Number(process.env[FAKE_MAX_LIFETIME_ENV]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_LIFETIME_MS;
}

/**
 * A one-line JS block to prepend to a `bun -e` fake. It exits the fake once
 * `ownerPid` is gone (EPERM still counts as alive) or after `maxMs`. The
 * deadline timer is not unref'd, so the fake keeps parking until then.
 * Contains no double quotes, backticks or `$`, so it is safe inside a bash
 * double-quoted `-e "..."` argument.
 */
export function guardJs(
  ownerPid: number = process.pid,
  maxMs: number = fakeMaxLifetimeMs(),
): string {
  return (
    `{const o=${String(ownerPid)},d=Date.now()+${String(maxMs)};` +
    `const t=setInterval(()=>{let a=true;try{process.kill(o,0)}catch(e){a=e.code==='EPERM'}` +
    `if(!a||Date.now()>d)process.exit(0)},250);t.unref?.();` +
    `setTimeout(()=>process.exit(0),${String(maxMs)});}`
  );
}

/**
 * A bash loop head that replaces `while :; do`: the loop ends once `ownerPid`
 * is gone or after `maxS` seconds. Use as `${guardSh()} sleep 0.05; done`.
 */
export function guardSh(
  ownerPid: number = process.pid,
  maxS: number = Math.ceil(fakeMaxLifetimeMs() / 1000),
): string {
  return `__end=$((SECONDS+${String(maxS)})); while [ $SECONDS -lt $__end ] && kill -0 ${String(ownerPid)} 2>/dev/null; do`;
}

/** `export` lines for a bash wrapper that execs a guard-aware fake. */
export function ownerExports(
  ownerPid: number = process.pid,
  maxMs: number = fakeMaxLifetimeMs(),
): string {
  return `export ${FAKE_OWNER_ENV}=${String(ownerPid)}\nexport ${FAKE_MAX_LIFETIME_ENV}=${String(maxMs)}\n`;
}

/**
 * In-process form of the same watchdog, for fakes written as TS files. Calls
 * `onExpire` once the owner named by FAKE_ENGINE_OWNER_PID is gone or the
 * FAKE_ENGINE_MAX_LIFETIME_MS bound passes. Without an owner only the bound
 * applies. The interval is unref'd: it never keeps a fake alive by itself.
 */
export function installLifetimeWatchdog(onExpire: () => void, pollMs = 250): void {
  const ownerRaw = Number(process.env[FAKE_OWNER_ENV]);
  const owner = Number.isInteger(ownerRaw) && ownerRaw > 0 ? ownerRaw : null;
  const deadline = Date.now() + fakeMaxLifetimeMs();
  const timer = setInterval(() => {
    let ownerAlive = true;
    if (owner !== null) {
      try {
        process.kill(owner, 0);
      } catch (error) {
        ownerAlive = (error as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    if (!ownerAlive || Date.now() > deadline) {
      clearInterval(timer);
      onExpire();
    }
  }, pollMs);
  timer.unref();
}

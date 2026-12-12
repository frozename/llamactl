# Updating a source install: `llamactl update`

`llamactl update` moves a host that runs llamactl from a git checkout to a
newer commit, or back, without stopping the model hosts the controller
manages. It is for source installs: a checkout whose controller
(`controller serve`) and agent (`agent serve`) run
`packages/cli/src/bin.ts` with bun as services. A compiled
`llamactl-agent` binary is updated with `llamactl agent update` instead.

```bash
llamactl update                     # --check: fetch, show what would change
llamactl update --apply             # update to origin/main
llamactl update --rollback          # back to where the last update came from
```

> **Existing deployments: set two variables first.** By default the history
> goes to `update-history.log` in the llamactl state home (`$DEV_STORAGE`, else
> `~/.llamactl`) and no heavy-job lock is taken. A host that updated with an
> earlier script (for example `llamactl-z13/bin/llamactl-update`, whose history
> is `llamactl-z13/state/update-history.log`) or serializes memory-heavy jobs
> behind a lock file should set, in the services' environment file or the
> shell:
>
> ```bash
> LLAMACTL_UPDATE_HISTORY=<existing update-history.log>   # keeps --rollback's default target
> LLAMACTL_UPDATE_HEAVY_LOCK=<host heavy-job lock file>   # held around bun install
> ```
>
> Without `LLAMACTL_UPDATE_HISTORY` the first `--rollback` has no history to
> read and needs an explicit `<ref>`.

## `--check` (the default)

Runs `git fetch` and changes nothing else. It reports:

- the current branch and commit, the target (`origin/main`, or `--ref <ref>`)
  and the commits in between;
- whether `bun.lock` or any `package.json` changed, so `bun install` will run;
- the target commit's CI state, from the `check` workflow
  (`gh run list --commit <sha> --workflow check`; `unknown` without `gh` or a
  GitHub `origin`);
- the controller and agent services, the agent's `/healthz`, and every
  managed model host (pid, endpoint, ready, idle);
- everything `--apply` would refuse.

`--json` prints the same as one JSON object on stdout; progress lines go to
stderr.

### Native oMLX owner restart preflight

`llamactl update` reports resident native oMLX workloads that require the
owner's private transport. It refuses to restart the owner while those
workloads remain resident, and checks again immediately before restart.
The scan uses the runtime resolved from the agent unit's declared environment.
When a wrapper sets its own runtime directory, expose that same setting in
the unit environment or verify the wrapper's actual runtime before using
the updater.

Before restarting a managed owner, use `llamactl residency status --node
<owner> --json` and the owner's workload configuration to identify resident
native oMLX ModelHosts. A running host can still require its private owner
transport after its desired manifest changes. The existing runtime record
marks that requirement as `requiresOwnerTransport`.

A detached native oMLX engine can keep its PID through an owner restart.
Both owner versions must support reattachment, and the incumbent must have a
valid launch receipt and pass the
[native oMLX checks](dynamic-residency.md#model-artifact-and-cache-identity).
The updater still refuses these restarts because its preflight cannot verify
that the target or rollback build will recover this binding. For a host
launched without a receipt, plan a verified managed relaunch in a drained
window. Check that its exact alias is present in the owner's authenticated
serving catalog before resuming traffic. See
[reattachment tracking](https://github.com/frozename/llamactl/issues/1217).

## `--apply`

`--apply` refuses, and changes nothing, when:

- the checkout has tracked local changes;
- the target does not contain the current commit (not a fast-forward);
- the target's CI is not `success` (override with `--allow-red-ci`);
- a service is down, the agent's `/healthz` is not `ok`, or a managed model
  host is not ready;
- it runs inside the controller or agent unit it is about to restart;
- the services cannot be matched to this checkout (see
  [Service managers](#service-managers)), or a unit's main process is a
  managed model host;
- a systemd unit's `KillMode` (`control-group`, `mixed`) would kill other
  processes in its cgroup when stopped, or a loaded systemd unit reports no
  `KillMode`, so that guard cannot be checked;
- a local `main` branch has commits the target does not contain (the switch
  below would move `main` off them);
- dependencies changed, `LLAMACTL_UPDATE_HEAVY_LOCK` is set, and the lock is
  not free within 30 min.

Then it appends `from=<branch>@<sha> to=<sha>` to the history file and runs,
in this order:

0. When dependencies changed and `LLAMACTL_UPDATE_HEAVY_LOCK` is set, take
   the heavy-job lock first, before anything is stopped, and hold it until
   the controller has been started again (step 4). Nothing is stopped while
   waiting for it.
1. Stop the controller. `controller serve` exits by itself about 20 s after
   the checkout's HEAD moves (its source-staleness reload), so it must be
   stopped before the switch. The model hosts keep serving: they are separate
   processes the next controller adopts.
2. Switch the checkout to the target on branch `main`
   (`git switch -C main <sha>`, tracking `origin/main`). The first update of a
   checkout on a feature branch leaves that branch where it was, as the
   rollback ref.
3. `bun install --frozen-lockfile --ignore-scripts`, only when dependencies
   changed. New code cannot start without its dependencies (llamactl imports
   `@novaproto/*` from npm). It runs in its own process group with a 15 min
   timeout; a timeout or a signal kills the whole group, so no install keeps
   writing `node_modules` afterwards.
4. Start the controller (and release the heavy-job lock).
5. Wait, up to 90 s, until the controller reports every managed model host
   `unchanged`, then check that each host kept its pid (a changed pid is a
   warning: the controller restarted that host).
6. Wait for the model hosts to be idle, up to `--wait-idle` seconds (default
   600). This is best-effort: the agent is restarted when the time is up.
7. Restart the agent. It never reloads itself; its port is down for a few
   seconds, so a request in flight may fail once.
8. Verify: HEAD is the target, both services are active, the agent's
   `/healthz` is `ok`, and every model host answers `/v1/models` and, when
   its ModelHost/ModelRun declares `spec.readiness`, that probe passes. The
   worker RPC `inferenceRpc.negotiate` outcome is printed for information.

Right before step 1 stops the controller and step 7 restarts the agent, the
updater reads the unit from systemd again and re-runs the KillMode/cgroup
guard. That step fails when a unit loaded at preflight can no longer be read
or reports no `KillMode`, or when its cgroup now holds another process.

If any step fails, the same procedure runs back to the previous ref (the
agent is restarted again only if the failed run got that far), the history
records `rolled-back to …`, and the command exits 1. If the rollback fails
too, the history records `failed …` and the command says what to check.

Whatever happens (a failed step, a failed rollback, an unexpected error, or
SIGINT/SIGTERM), the last thing the command does is start the controller if
it is not running, so it is never left stopped. A rollback that has to wait
for the heavy-job lock (the forward run had already released it) waits up to
5 min before stopping anything, then goes ahead without the lock; the
install stays memory-capped.

SIGINT or SIGTERM stops the procedure after its current step (an install is
killed), skips the automatic rollback, starts the controller, records
`failed … interrupted`, and exits 130. The checkout may then be at either
ref: run `llamactl update --check`, and `--rollback` if needed. A third
signal exits at once without that cleanup.

## `--rollback [<ref>]`

Runs the same procedure to `<ref>`: `branch@sha`, a sha, or any git revision.
Without `<ref>` it reads the history, newest entry first:

- an update or a rollback that verified: go back to where it came from (so a
  second `--rollback` undoes the first);
- an update that failed and was rolled back: skipped (the checkout is already
  back), the entry before it decides;
- an update whose rollback failed too, or that never finished: go back to
  where it came from;
- a rollback that failed or never finished: retry it (go to its target), so a
  re-run never turns around half way.

`main@<sha>` resets `main` to that commit;
another branch is restored only if it still points at the recorded commit,
otherwise the checkout is left detached at it. A rollback refuses only on
tracked local changes, an unmatched service setup, or running inside a unit
it restarts; it does not check CI or health.

A binary rollback cannot resolve an unknown residency operation. For a
dynamic residency canary, fence new traffic and reconcile durable operations
and engine generations before switching to the previous build. Keep the
current store and unresolved reservations intact. Pause automated updates
while an operation remains unresolved. Approve the downgrade only after
verifying that the target build honors the current ledger. Follow the
[staged residency rollback](dynamic-residency.md#staged-enable-order-and-rollback)
before returning the node to service.

## Worker nodes: `--agent-only`

A worker node whose local controller was retired and handed to a central
one (#223) runs only the agent from this checkout. Without `--agent-only`,
`--check` reports the inactive controller unit and `--apply` refuses, since
the default procedure stops, starts and watches it. Update such a node with

```bash
llamactl update --apply --agent-only      # likewise --check / --rollback
```

The local controller unit is then never stopped, started or awaited, and the
final "start the controller if it is not running" guard is skipped. The fetch,
CI and health checks, switch, install, idle wait, agent restart, verify,
history and automatic rollback all still run, covering the agent only. The
settings in [Configuration](#configuration) are read from the agent unit's
environment instead of the controller's, and `LLAMACTL_UPDATE_HEAVY_LOCK` is
held from before the switch until the install is done (and dropped on every
exit path).

`--agent-only` refuses while the controller unit is still active on the node:
stop and disable it there first (it must not supervise the same model hosts
as the central controller), or drop the flag on a node that keeps its own
controller.

## History

One line per event, appended to `$LLAMACTL_UPDATE_HISTORY`, else
`update-history.log` in the llamactl state home (`$DEV_STORAGE`, else
`~/.llamactl`; the same base as the kubeconfig and the workloads dir). With
`DEV_STORAGE` set that is `$DEV_STORAGE/update-history.log`, which is not
where an earlier update script kept its history: point
`LLAMACTL_UPDATE_HISTORY` at that file to keep it (the line format is the
same).

```text
2026-10-21T21:28:23.000Z from=feat/strata-engine@5b5bc51… to=5b91e5c0…
2026-10-21T21:29:41.000Z ok 5b91e5c
2026-10-22T09:02:10.000Z rollback from=main@5b91e5c0… to=feat/strata-engine@5b5bc51…
2026-10-22T09:03:02.000Z failed 5b5bc51 rollback failed (switch: …index.lock…)
```

## Service managers

`llamactl update` only stops, starts or restarts a unit it has matched to this
checkout, and never looks processes up by name. If it cannot match both
services, `--apply` and `--rollback` refuse and say what to configure.

**systemd (Linux)**: user units, default `llamactl-controller.service` and
`llamactl-agent.service`. A unit with a default name must be loaded and its
`ExecStart` must run `<checkout>/packages/cli/src/bin.ts controller serve`
(or `agent serve`). A unit named with `--controller-unit`/`--agent-unit` (or
the matching environment variable) is trusted, with a warning when its
command line does not show the checkout, e.g. behind a wrapper script.
The model hosts the controller starts live in its cgroup (it runs the local
node's applies in-process and never launches engines in systemd scopes), so
the controller unit needs `KillMode=process`: with `control-group` or `mixed`,
the updater refuses whenever the unit's `cgroup.procs` lists anything besides
its main process (when the cgroup is unreadable, it falls back to the model
hosts found through their pid files). It also refuses
a unit whose main process is a managed model host, which catches a wrongly
named unit. Stops, starts and restarts go through `systemctl --user`.

Engines the agent launches normally run outside its cgroup. On Linux the
agent starts each ModelHost and ModelRun engine through `systemd-run --user
--scope` in its own transient scope, `llamactl-engine-<workload>-<12 hex>.scope`,
in `llamactl-engines.slice`. `LLAMACTL_ENGINE_SCOPE=off` in the agent's
environment turns this off, so engines are direct spawns inside the agent
cgroup again. With scopes on, an engine whose scope cannot be set up (an
environment conflict or a failed systemd check) falls back to a direct spawn
inside the agent cgroup. `LLAMACTL_ENGINE_SCOPE=require` refuses an engine
start that cannot get a scope instead of falling back to a direct spawn. Any
other value is treated as on, and the agent prints a startup warning that
quotes it; an empty value, `on`, `off` and `require` give no warning, and
the value is not trimmed or case-folded, so `OFF` or `required` is treated
as on. With scopes on, the agent unit can run `KillMode=mixed`: the same
check applies
(the updater refuses while the cgroup holds any process besides the main one,
such as an engine that fell back to a direct spawn, with the same pid-file
fallback), and a unit whose cgroup holds only its main process is stopped and
restarted normally. New agent units still default to `KillMode=process`. To
opt in, use `llamactl agent install-systemd --kill-mode=mixed`. It is for user
units only: it refuses `--scope=system`, `LLAMACTL_ENGINE_SCOPE=off` in
`--env` or `--env-file`, and an existing unit whose cgroup holds other
processes.
A reinstall rewrites only the main unit file, so the unit's existing drop-ins
keep applying: before it installs anything, it reads the drop-ins systemd lists
for a loaded unit and refuses when their `Environment=` and `EnvironmentFile=`
settings, applied in drop-in order, leave `LLAMACTL_ENGINE_SCOPE=off`, or when
a drop-in that systemd lists cannot be read. `--dry-run` skips the drop-in and
cgroup checks.
Every user unit also inherits the systemd user manager environment
(`systemctl --user set-environment`), so a live `--kill-mode=mixed` install
reads `systemctl --user show-environment` before it copies the binary or
probes the cgroup, and starts from its `LLAMACTL_ENGINE_SCOPE`. `--env`,
`--env-file` and the drop-ins' `Environment=` and `EnvironmentFile=` settings
override that value, and an empty drop-in `Environment=` falls back to it. The
install refuses when the manager environment leaves `LLAMACTL_ENGINE_SCOPE=off`,
and the refusal names the manager environment and
`systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE` as the fix; it
refuses when `systemctl --user show-environment` fails, recommending
`--kill-mode=process`. `--dry-run` skips this read too. In drop-in
`EnvironmentFile=` paths it expands `%h`, `%u`, `%U`, `%t`, `%i`/`%I` and `%%`,
and refuses a path with any other specifier or one it cannot resolve, such as
`%t` without `XDG_RUNTIME_DIR`.
When those checks pass, a `--kill-mode=mixed` install warns, without refusing,
unless the `LLAMACTL_ENGINE_SCOPE` value they resolve is exactly `require`:
with scopes merely on, an engine whose scope cannot be set up still falls back
to a direct spawn inside the agent cgroup, where the unit's next stop,
restart or crash kills it. Pass `--env=LLAMACTL_ENGINE_SCOPE=require` to
refuse such a launch instead. Under `--dry-run` the warning considers only
`--env` and `--env-file`.
It checks the cgroup again right before it writes the unit, and
refuses when a unit that was loaded at the first check can no longer be read
from systemd. On hosts set up with the install script, use
`install-agent.sh?token=<token>&killMode=mixed` instead, which checks the same
cgroup before it downloads the agent, writes the unit or registers the node,
and checks it again on Linux right before it writes the unit file. Like
`agent install-systemd`, the script also reads the drop-ins systemd lists for
a loaded unit before the download, and refuses when their `Environment=`
settings, applied in drop-in order, leave `LLAMACTL_ENGINE_SCOPE=off`, or when
a listed drop-in cannot be read. It also reads the files those drop-ins name in
`EnvironmentFile=` settings, after every `Environment=` setting, and refuses
when one of them leaves `LLAMACTL_ENGINE_SCOPE=off`; it skips a file it cannot
read, like `agent install-systemd`.
Before it reads one, it expands `%h`, `%u`, `%U`, `%t` and `%%` in the
path, with `%i` and `%I` expanding to nothing since the agent unit is not a
template, and refuses a path with any other specifier or one it cannot
resolve, such as `%t` without `XDG_RUNTIME_DIR`. The script joins drop-in
lines continued with a trailing backslash before it reads them, as systemd
does. When `systemctl --user show` can read the unit, including on a fresh
install, the first check also reads `systemctl --user show-environment` and
refuses when the systemd user manager environment sets
`LLAMACTL_ENGINE_SCOPE=off` (the last value wins) and no drop-in
`Environment=` or `EnvironmentFile=` setting assigns it; the refusal names
`systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE` as the fix. An
empty drop-in `Environment=` falls back to the manager value, and the script
refuses when `systemctl --user show-environment` fails. Unlike
`agent install-systemd`, it skips this read when `systemctl --user show`
fails for the unit, and the re-check right before the unit write does not
repeat it.
Once the first check's refusals pass, the script warns on stderr, without
refusing, unless the `LLAMACTL_ENGINE_SCOPE` value it resolves is exactly
`require`: with scopes merely on, an engine whose scope cannot be set up
still falls back to a direct spawn inside the agent cgroup, where the unit's
next stop, restart or crash kills it. It resolves that value in systemd's
order: a drop-in's `EnvironmentFile=` file wins over a drop-in
`Environment=` setting, which wins over the systemd user manager environment,
and the warning names where the value came from, or says it is unset. It reads
drop-ins only for a unit systemd has already loaded, so on a fresh node it
warns even when a drop-in already sets
`Environment=LLAMACTL_ENGINE_SCOPE=require`. To clear it, set
`LLAMACTL_ENGINE_SCOPE=require`, for example with
`Environment=LLAMACTL_ENGINE_SCOPE=require` in a
`llamactl-agent.service` drop-in. The warning is skipped when `systemctl
--user show` fails for the unit, and the re-check right before the unit write
does not repeat it.
A refusal at that second check leaves the node registered and the existing
unit with its current KillMode. The second check fails closed: when a unit
that was loaded at the first check can no longer be read from systemd, or
`systemctl` is no longer found, the script refuses instead of writing a
`KillMode=mixed` unit.
`llamactl deploy-node <name> --kill-mode=mixed` mints the bootstrap token and
prints that install one-liner with `&killMode=mixed` added.

`--check` and `--apply` warn, without refusing, when the agent unit has
`KillMode=mixed` or `KillMode=control-group` and its environment
(`Environment=` and `EnvironmentFile=` settings, drop-ins included) sets
`LLAMACTL_ENGINE_SCOPE=off`: engines the agent launches after the restart are
direct spawns inside its cgroup, so its next stop or restart would kill them,
and `llamactl update` refuses at that point. The warning covers every run that
reads the agent unit, including `--agent-only`. It matches only exactly `off`
(no trimming or case folding, like the agent itself), and the controller unit's
`LLAMACTL_ENGINE_SCOPE` is ignored. To clear it, drop
`LLAMACTL_ENGINE_SCOPE=off` from the unit, drop-in or environment file, or set
`KillMode=process` on the agent unit.

When the agent unit sets no `LLAMACTL_ENGINE_SCOPE` itself, `--check` and
`--apply` read `systemctl --user show-environment` and give the same warning
when the systemd user manager environment sets `LLAMACTL_ENGINE_SCOPE=off`,
which the unit inherits; the last value wins, and only exactly `off` counts. A
value set in the unit, either way, wins over the manager's and skips the read,
and when the manager environment cannot be read the warning is skipped (the
cgroup check still refuses at stop time). To clear it, run
`systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE`, set
`LLAMACTL_ENGINE_SCOPE` in the unit, or set `KillMode=process` on the agent
unit.

`--check` and `--apply` also warn, without refusing, when the controller unit
has `KillMode=mixed` or `KillMode=control-group`, even when its cgroup holds
only its main process and the update goes ahead: the controller never launches
model hosts in their own systemd scopes, so every host it starts after the
restart lives in its cgroup, its next stop or restart would kill them, and
`llamactl update` refuses at that point. This warning does not depend on the
controller's environment. `--agent-only` drops the controller unit, so it never
gives this warning. To clear it, set `KillMode=process` on the controller unit.

`llamactl controller handover --to=<central> --node=<name>` applies the same
controller rule before it stops the local controller. When a local controller
holds the workloads lock, the hand-over describes its unit before it queries
the central or writes any label, `--dry-run` included, and refuses when the
unit has `KillMode=mixed` or `KillMode=control-group` and its `cgroup.procs`
lists any process besides its main one, or when that cgroup cannot be read:
unlike `llamactl update`, it has no pid-file fallback. `LLAMACTL_ENGINE_SCOPE`
does not change this, since the controller never launches model hosts in their
own systemd scopes. It also refuses a loaded systemd unit for which systemd
reports no KillMode, and a controller whose unit is not loaded. Each of these
refusals exits 1 with nothing labelled and the local controller still running;
the fix is to set `KillMode=process` on the controller unit. The hand-over
checks the unit again right before `systemctl --user stop`; a refusal there
exits 1 and leaves the hosts labelled `llamactl.io/managed-by=<central>`, and
the still-running local controller skips them. A unit that passes is stopped,
then disabled with `systemctl --user disable`, and the hand-over waits for the
controller lock to clear. launchd jobs carry no KillMode, so on macOS the job
is booted out and disabled without this check.

`llamactl doctor` reports the controller unit's effective KillMode, so it is
worth running before an update. On Linux its `units` check reads
`llamactl-controller.service` and its `.d/*.conf` drop-ins (in file name
order) from `$XDG_CONFIG_HOME/systemd/user`, or `~/.config/systemd/user`, and
merges the `[Service]` `KillMode=` settings the way systemd does: the last
assignment wins, an empty one resets it, and an unknown value is ignored. It
warns on `KillMode=mixed` or `KillMode=control-group`, and when no file sets
`KillMode`, since systemd's default `control-group` kills every model host the
controller started when the unit stops or restarts; `process` and `none` pass.
The fix it prints adds a `killmode.conf` drop-in with `KillMode=process` in
`[Service]`, then `systemctl --user daemon-reload` before the next stop or
restart, since restarting the unit first would kill the hosts. The probe reads
only that directory: drop-ins under `/etc/systemd/user`, `user.control` and
`/run` are not read. The probe joins backslash line continuations the way
systemd does: a line ending in an odd number of backslashes continues on the
next, and comment lines inside a continuation are dropped. This applies to
the agent check as well. It
reports nothing on non-Linux hosts, with `--skip=units`, or when neither the
unit file nor a drop-in is installed there.

The same `units` check reads `llamactl-agent.service` and its `.d/*.conf`
drop-ins from that directory and warns when the agent unit's KillMode kills
its cgroup while its environment sets `LLAMACTL_ENGINE_SCOPE=off`: engines
the agent launches are then direct spawns inside its cgroup, so stopping or
restarting it kills them. It warns on `KillMode=mixed`,
`KillMode=control-group` and when no file sets `KillMode`; `KillMode=process`
and `KillMode=none` stay quiet whatever the scope. It merges the
`Environment=` settings in the same file order (an empty `Environment=`
resets them), then reads the files that `EnvironmentFile=` settings name (a
leading `-` marks an optional file, and an empty `EnvironmentFile=` clears
the list), and a value from those files overrides `Environment=`. A file it
cannot read is skipped. `EnvironmentFile=` paths have `%h`, `%u`, `%U`, `%t`,
`%i`/`%I` and `%%` expanded, and a path with any other specifier, or one it
cannot resolve, is skipped the same way. When the unit, its drop-ins and its
environment files leave `LLAMACTL_ENGINE_SCOPE` unset, the check reads
`systemctl --user show-environment` and uses the systemd user manager
environment's value, which the unit inherits (the last line wins); when that
read fails, it stays quiet. Only exactly `off` counts, as in `llamactl update`.
The warning names the file that set each value, and its fix is to remove
`LLAMACTL_ENGINE_SCOPE=off` or add the same `killmode.conf` drop-in with
`KillMode=process`. For a value from the manager environment, the warning
names the `systemd user manager environment` instead, and the fix is
`systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE` or setting
`LLAMACTL_ENGINE_SCOPE` in the unit, alongside the same `killmode.conf`
drop-in. Like any doctor warning, it makes `llamactl doctor`
exit 1.
The same `units` check also reads the live agent unit with `systemctl --user show`
(`LoadState`, `KillMode`, `MainPID`, `ControlGroup`) and that unit's `cgroup.procs`,
and warns when that live KillMode kills its cgroup and `cgroup.procs` lists any
process besides the unit's main one: stopping or restarting the agent kills those
processes, and `llamactl update` refuses until they are gone. It applies the same
rule as `llamactl update`: any KillMode other than `process` or `none` counts as
killing, and with no main pid every listed process counts. It stays quiet when
`systemctl --user show` fails, the unit is not loaded, its `ControlGroup` is empty,
systemd reports no KillMode, or `cgroup.procs` cannot be read, and like the file
checks it runs only on Linux and only when the agent unit file or a drop-in is
installed in that directory. Its fix is to stop those workloads and start them again
so each engine relaunches in its own systemd scope (an unchanged re-apply adopts the
running engine and does not move it; check `LLAMACTL_ENGINE_SCOPE` and the user bus
first), or to add the same `killmode.conf` drop-in with `KillMode=process`. The
process list is a point-in-time read, so re-run `llamactl doctor` to confirm before
acting. Like the other doctor warnings, it makes `llamactl doctor` exit 1.

**launchd (macOS)**: default labels `com.llamactl.controller` and
`com.llamactl.agent` in `gui/<uid>`. The controller is stopped with
`launchctl bootout` and started with `launchctl bootstrap` from the plist
launchd reports for it, so a job registered without a plist cannot be updated;
the agent is restarted with `launchctl kickstart -k`. A freshly bootstrapped
job shows `state = xpcproxy` (its spawn trampoline) for a moment before
`state = running`; the updater waits up to 45 s for `running` before calling
such a unit inactive. When `com.llamactl.agent`
is not loaded and no agent name was configured explicitly, the updater also
tries `com.llamactl.node-agent`, the label `llamactl infra` deploys use. The
other control-plane jobs (`llamactl infra restart-control-plane`'s allowlist:
fleet-aggregator, fleet-supervisor, internal-proxy, node-agent) are never
stopped or restarted by `llamactl update`; when one of them runs this checkout,
`--check` and `--apply` warn that it keeps running old code until
`llamactl infra restart-control-plane` restarts it.

Bun: the update installs with the bun binary in the controller's (or agent's)
command line, else the one running `llamactl update`.

## Configuration

Flags win over environment variables. The updater also reads the controller
unit's environment (`systemctl show -p Environment -p EnvironmentFiles`, so
unit specifiers are expanded, with `EnvironmentFile=` overriding
`Environment=` as systemd applies them; launchd: the job's environment), so
these can live in the services' environment file:

| Flag / variable                                            | Meaning                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------ |
| `--ref <ref>`                                              | Target for `--check`/`--apply` (default `origin/main`).      |
| `--allow-red-ci`                                           | Apply although the target's CI is not green.                 |
| `--wait-idle <s>`                                          | Idle wait before the agent restart (default 600).            |
| `--json`                                                   | Machine output.                                              |
| `--repo <dir>`                                             | Checkout to update (default: the one running the CLI).       |
| `--service-manager <m>`                                    | `systemd` or `launchd` (default: by platform).               |
| `--controller-unit <n>`, `LLAMACTL_UPDATE_CONTROLLER_UNIT` | Controller unit or label.                                    |
| `--agent-unit <n>`, `LLAMACTL_UPDATE_AGENT_UNIT`           | Agent unit or label.                                         |
| `LLAMACTL_UPDATE_HISTORY`                                  | History file (set it on existing deployments, see above).    |
| `LLAMACTL_UPDATE_HEAVY_LOCK`                               | Heavy-job lock, held from before the stop until the start.   |
| `LLAMACTL_UPDATE_AGENT_URL`                                | Agent base URL, when not derivable from its unit and config. |
| `LLAMACTL_UPDATE_CONTROLLER_LOG`                           | Controller stdout file, when the unit does not say.          |
| `LLAMACTL_UPDATE_GH_REPO`                                  | `owner/repo` for the CI lookup (default: from `origin`).     |

The unit names are read from the process environment and flags only (the
unit's own environment cannot name the unit). Model-host pid files, the agent
config and the default history path are resolved with the controller unit's
environment, which wins over the shell's, so the update sees the state the
services use even from a shell that does not load their environment file.

The controller's output is read from the file its unit writes stdout to
(`StandardOutput=append:…` from `systemctl cat`, with `%h`, `%u`, `%U`, `%t`
expanded; or launchd's `StandardOutPath`), else from the journal. Without
either, the updater only checks that the controller stays up for 25 s and that
the model hosts kept their pids.

When workload manifests exist but no running model host is found, `--check`
and `--apply` warn: the runtime dir the updater resolved is probably not the
services' (check `LOCAL_AI_RUNTIME_DIR`).

## Memory and locking

On Linux with `systemd-run` and `choom`, `bun install` runs as

```bash
systemd-run --user --scope --collect -q -p MemoryHigh=12G -p MemoryMax=16G -p MemorySwapMax=1G \
  -- choom -n 900 -- <bun> install --frozen-lockfile --ignore-scripts
```

(systemd 255 rejects `OOMScoreAdjust` on scopes, hence `choom`). Without those
tools it runs the plain install and warns.

`LLAMACTL_UPDATE_HEAVY_LOCK` is not wrapped around the install: the updater
holds an `flock(1)` on it from before the controller stops until the
controller has started (step 0 to 4), in a child process that lets go when the
updater exits for any reason. The lock wait therefore never counts against
the install's timeout, and never happens while the controller is down.

## Where to run it

From a terminal, or as its own transient unit:

```bash
systemd-run --user --unit llamactl-update --collect \
  <bun> <checkout>/packages/cli/src/bin.ts update --apply
journalctl --user -u llamactl-update -f
```

Never from inside the controller or agent service (for example a tool the
agent runs): restarting the unit would kill the update half way. The updater
checks its own cgroup (Linux) or parent processes (macOS) and refuses.

Once HEAD has moved, the running updater does not load modules from the
checkout; everything after the switch runs as child processes and HTTP
probes.

## Probes

- Agent: `GET https://<bind>:<port>/healthz` must return `ok`. The address
  comes from the agent unit's `--bind`/`--port`/`--dir` flags over its
  `agent.yaml`; a wildcard bind is probed on `127.0.0.1`. TLS is not verified
  (the agent's certificate is self-signed) and no credentials are sent.
- Model hosts: ready when `GET /v1/models` lists a model and, if
  `spec.readiness` (`path`, `expectStatus`, `expectJson`) is declared,
  `GET <path>` returns `expectStatus` (default 200) with the expected
  top-level JSON fields. The probe is unauthenticated and has a 3 s timeout.
  Idle, checked in this order: a JSON `/metrics` reports `live.state` `idle`
  with nothing `queued` (Strata; preferred, since its `/slots` ignores queued
  requests and is empty while the engine is down); llama-server's `/slots`
  lists slots and none is processing; llama-server's Prometheus `/metrics`
  request gauges are zero. Anything else is unknown and does not block.

## Exit codes

`0` check done, up to date, applied, or rolled back on request; `1` refused,
failed (after an automatic rollback), or an error; `2` usage error; `130`
interrupted by SIGINT/SIGTERM (the controller was started again).

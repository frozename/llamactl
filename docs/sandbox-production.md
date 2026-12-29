# Sandbox node on a Linux inference host

This guide covers the node side of the sandbox: enabling the agent's `sandbox` block on a Linux host that also serves inference, checking that it serves, turning it off, rolling it back, and the decode-guard evidence run. The client side, `llamactl sandbox` on a workstation, is in [sandbox-client.md](sandbox-client.md).

The `sandbox` block is optional and disabled by default. Nothing in this guide changes a default. Values in angle brackets, such as `<agent dir>` or `<agent account>`, are host-specific placeholders. Keep the real values in the operator's private record, not in issues or pull requests.

Some behaviour described here depends on a fix that has not landed yet, the class-id fix. Each place it affects says "(after the class-id fix lands)". Enable the node only on an agent revision that includes it.

## What the agent runs when the block is enabled

- The Cell node service, inside the agent process. It is published on the agent's tRPC endpoint as the `sandbox.*` procedures for `ll_sbx_` bearers. Operator bearers reach only `sandbox.list`, `sandbox.drain` and `sandbox.operatorOffer`.
- The data-plane relay, a unix socket at `<cellRoot>/run/dp.sock`. Client SSH sessions reach it through the forced command `agent sandbox-exec --dir <agent dir> --client <client id>`.
- Rootless Podman containers, one per lease, named `cell-<lease id>`, placed under `cgroupParent` when it is set.
- The decode guard. It ticks every 5 seconds and records each tick in `guard-history.sqlite`, next to the lease database. Seven days of ticks are kept.
- The pool carve-out. At startup, `pool.memGiB` is subtracted from managed residency's memory budget.

## Host prerequisites

- Linux with cgroup v2, and an OpenSSH server. `PerSourcePenalties` needs OpenSSH 9.8 or later.
- The agent serves TLS. Sandbox clients pin the agent's SPKI and refuse plain HTTP. The agent also refuses, with 403, every request that carries a sandbox token over plain HTTP from a peer that is not on loopback.
- Rootless Podman works for the agent account. That needs subordinate uid and gid ranges, a running user manager (`loginctl enable-linger <agent account>`), `/run/user/<uid>`, and delegation of the cpu, memory and pids controllers to that user manager.
- A user slice unit for the agent account, so that `llsbx.slice` exists before the first lease and the throttle can set its quota. Create `~/.config/systemd/user/llsbx.slice` for the agent account, then run `systemctl --user daemon-reload` as that account:

  ```ini
  [Unit]
  Description=llamactl sandbox slice

  [Slice]
  CPUAccounting=yes
  ```

- A short `cellRoot`. The relay socket path `<cellRoot>/run/dp.sock` must fit in 100 bytes, so `cellRoot` can be at most 88 bytes long. `dependencyFetchControlRoot`, if set, can be at most 64 bytes.
- A runtime image pinned by digest (`<name>@sha256:<64 hex digits>`) that rootless Podman can pull or already holds.
- Inference engines the guard can read. For each llama-server workload, the guard reads `GET /slots` and `GET /metrics` on the workload's local port. Start llama-server with `--metrics`, and not with `--no-slots`. Only the engine that `guard.probe.url` points at may require an API key. The guard sends the `guard.probe.apiKeyRef` key on its reads of that workload alone, and reads every other workload with no credentials (see `guard.probe.apiKeyRef` under [Configuration](#configuration)). Check each engine with `curl -fsS http://127.0.0.1:<engine port>/slots` and `curl -fsS http://127.0.0.1:<engine port>/metrics`. Add `-H 'Authorization: Bearer <key>'` only for the engine that `guard.probe.url` points at. Every other engine must answer both reads without credentials. The guard cannot read a second engine that requires a key, even the same key. If a workload gives neither reading, for example because its engine refuses both reads as unauthorized, the guard treats it as busy all the time. The probe then never runs, and the guard has no measurement (see [When the guard has no measurement](#when-the-guard-has-no-measurement)). Step 6 of [Verify](#verify-the-node-is-serving) checks this for every engine type.

## The data-plane account

Clients reach the data plane over SSH as the `dataPlane[].user` account. That account must be the agent's own account:

- The forced command connects only to a relay socket owned by its own uid.
- The relay creates its socket with mode `0600`, in a `0700` directory owned by the agent.
- Rootless Podman runs the lease containers under the same uid.

What that means: one uid holds `agent.yaml` (credential hashes and worker credentials), the TLS private key, the exec-token key and the lease database, and the same uid controls the inference engines. The container boundary is therefore the only boundary between sandbox work and the agent. Anything that runs as this uid, whether through a login, an extra key or a failure of the container boundary, can act as the agent and can connect to the relay under any client id.

Rules for the account:

1. Its authorized keys hold only lines printed by `llamactl agent sandbox-credential authorized-keys-line`, one per client key, of the form `restrict,from="<client address>",command="<agent binary> agent sandbox-exec --dir <agent dir> --client <client id>" ssh-ed25519 <key>`. Remove every other key. Any other key, or a line that lacks `restrict`, `from=` or `command=`, gives more than the forced command, up to a full login as the agent.
2. Keep the authorized keys out of the account's own reach. Point `AuthorizedKeysFile` for the account at a root-owned file, for example `/etc/ssh/authorized_keys/%u` (owner root, mode `0644`), so that nothing running as the agent account can add a login key for itself.
3. Nothing else runs as this uid: no other services, scheduled jobs or user workloads. Operators do not log in as the account. They run agent commands from their own accounts with `sudo -u <agent account>`.
4. The account has no usable password. Lock it, and allow only public-key logins for it in sshd.

Planned hardening is tracked as a follow-up to #1666. It moves the sandbox runtime and the forced command to a dedicated unprivileged account, makes the relay socket group-accessible to that account only and checks the peer with `SO_PEERCRED` on accept, and leaves `agent.yaml` and the exec-token key unreadable by that account. Until it lands, the rules above are the boundary.

## sshd settings for the data-plane account

Each SSH session with a sandbox key starts a full agent process: the Bun runtime starts and loads `agent.yaml`. That happens before the relay's connection caps apply (32 connections in total, 8 per client), and the process runs outside the sandbox slice and the pool carve-out. The settings below bound that cost and keep the session from taking settings from the client.

In the global section (these options are not accepted inside `Match`):

```text
MaxStartups 20:30:60
PerSourcePenaltyExemptList <client address>,<client address>
PermitUserEnvironment no
```

The sandbox client checks the host key on every run. Before its first data-plane session, it runs `ssh-keyscan` against the host. That opens one connection for each of the five key types, and each connection closes without attempting authentication. Size both settings for that:

- `MaxStartups` bounds concurrent unauthenticated connections. sshd starts refusing at random at `start` pending connections (the first number) and refuses all of them at `full` (the last). Each run start holds about 6 at once: five key scans and the data-plane session. Set `start` to at least 6 × `pool.slots`, plus the host's other SSH use. `20:30:60` suits a pool of two or three slots.
- `PerSourcePenalties` is on by default from OpenSSH 9.8. Its `noauth` penalty, 1 s by default, applies to every key-scan connection, so each run adds about 5 s of penalty to the client's address. sshd refuses the address once more than 15 s (`min`) is outstanding. Three or four runs that start within a few seconds of each other from one client are enough. A client with `activeLeaseLimit` above 2, or the evidence loops below, starts runs like that. The runs that follow then defer with `llamactl sandbox: DEFER ssh`. List the sandbox clients' fixed addresses in `PerSourcePenaltyExemptList`. Each authorized keys line already pins its client to that address with `from=`. Penalties stay on for every other source. Lowering `noauth` instead would change the penalty for every source.

For the account:

```text
Match User <agent account>
    AuthorizedKeysFile /etc/ssh/authorized_keys/%u
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    MaxSessions 1
    MaxAuthTries 2
    PermitTTY no
    DisableForwarding yes
    PermitUserRC no
```

`MaxSessions 1` allows one session per connection. The sandbox client starts one `ssh` process per data-plane verb and shares no connections, so it needs no more. The limit stops a client from opening many forced-command processes over one authenticated connection.

### Put the sessions in the sandbox slice

Place the account's SSH sessions in `llsbx.slice`, so that their CPU counts against the sandbox and the guard's throttle applies to them. Do not limit `user-<uid>.slice` for this: the agent and its inference engines run under the same user.

One way is to start the forced command in a transient scope in the slice. Prefix the command in each authorized keys line:

```text
restrict,from="<client address>",command="/usr/bin/systemd-run --user --scope --quiet --slice=llsbx.slice <agent binary> agent sandbox-exec --dir <agent dir> --client <client id>" ssh-ed25519 <key>
```

This needs `UsePAM yes` with `pam_systemd`, so that the session can reach the account's user manager. `--quiet` keeps systemd-run's own message out of the data-plane stream. Test one session before rollout: while a client run is active, `systemctl --user status llsbx.slice`, run as the agent account, lists a `run-*.scope` next to the lease container. `authorized-keys-line` prints the line without the prefix, so add the prefix again to every line you generate or regenerate.

### The session environment

The forced command must not take settings from the client. An SSH client can ask sshd to set environment variables, and whether sshd accepts them depends on `AcceptEnv` and `PermitUserEnvironment`. The forced command clears its environment, keeping only `SSH_ORIGINAL_COMMAND`, before it reads `agent.yaml` or connects to the relay. The Bun runtime and the agent CLI start before that, with the session environment, and `BUN_*` variables change runtime behaviour.

- Keep `PermitUserEnvironment no`, the default.
- No `AcceptEnv` pattern that applies to this account may match `LLAMACTL_*`, `DEV_STORAGE`, `BUN_*` or `NODE_*`, and no wildcard may cover them. A global `AcceptEnv` also applies to this account. Many distributions ship `AcceptEnv LANG LC_*`. Locale variables are harmless here, but anything broader is not. The sandbox client sends no environment.
- Check the effective settings for a client connection:

  ```sh
  sudo sshd -T -C user=<agent account>,host=<client name>,addr=<client address> \
    | grep -E '^(acceptenv|permituserenvironment|maxsessions|maxstartups|persourcepenalties|persourcepenaltyexemptlist|permittty|disableforwarding|authorizedkeysfile) '
  ```

The forced command takes the agent directory only from its `--dir` argument. `LLAMACTL_AGENT_DIR`, `DEV_STORAGE` and `HOME` in the session environment do not choose the `agent.yaml` it reads or the relay socket it connects to, and `SetEnv` in the `Match` block does not either. `authorized-keys-line` writes the directory it is given with `--dir`, or the default agent directory, as an absolute path. Run it with the directory the agent serves from. It refuses a directory that is not a clean absolute path made of letters, digits and `._/+-`. A line without `--dir`, written by an earlier agent revision, is refused with `@@SANDBOX-ERR unavailable Forced command has no agent directory; re-issue its authorized_keys line@@` and exit status 69. Regenerate every such line when you upgrade from such a revision.

## Configuration

Write the block with `enabled: false` first. The credential commands need a block to edit, and an enabled block needs at least one client. The values below illustrate the shape. Size them for the host.

```yaml
sandbox:
  enabled: false
  cellRoot: <cell root>
  leaseDatabasePath: <state dir>/leases.sqlite
  execTokenKeyFile: <state dir>/exec-token.key
  imageAllowlist:
    - <registry>/<image>@sha256:<64 hex digits>
  cgroupParent: llsbx.slice
  pool:
    name: default
    slots: 2
    memGiB: 12
    cpuQuotaPct: 200
  admission:
    hostMemoryReserveGiB: <GiB that must stay free for inference>
    maxLoad1: <one-minute load average ceiling>
    maxSwapPct: <swap use ceiling, percent>
    activeLeaseLimit: <active leases per client>
  guard:
    probe:
      url: http://127.0.0.1:<engine port>
  dataPlane:
    - flavour: linux-container
      host: <address clients use for SSH>
      port: <SSH port>
      user: <agent account>
      hostKeyFingerprint: SHA256:<host key fingerprint>
```

`issue` and `revoke` rewrite `agent.yaml`. They drop comments inside the sandbox block and unknown top-level keys, and they write the default `bindHost` and `port` if those are missing. Back up `agent.yaml` first and keep notes elsewhere.

The agent ignores a block that fails validation, a block with a client token hash that equals another credential's hash, and an enabled block that sets `controlKeys`. The agent log then shows `[agent] <path>: ignoring the sandbox block (<reason>)`. An ignored block is not the same as `enabled: false`. When the agent starts with an ignored block, it does not start the sandbox service. When a running agent reads one, it refuses sandbox requests and data-plane sessions and ends event streams, as `enabled: false` does, but it releases no lease (see [Kill path](#kill-path-enabled-false)).

| Key                                                              | Default                                          | Applied                                 | Notes                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `enabled`                                                        | `false`                                          | live, if the sandbox service is running | Setting `false` is the kill path. See [Re-enabling](#re-enabling).                        |
| `nodeId`                                                         | the agent's node name                            | start                                   |                                                                                           |
| `cellRoot`                                                       | required                                         | start                                   | At most 88 bytes. Owned by the agent account.                                             |
| `workspaceRoot`, `dependencyCacheRoot`, `dependencyRoot`         | under `cellRoot`                                 | start                                   | Must not overlap each other.                                                              |
| `imageAllowlist`                                                 | required                                         | start                                   | Digest-pinned. The first entry is the runtime image.                                      |
| `leaseDatabasePath`, `execTokenKeyFile`                          | required                                         | start                                   | Outside every sandbox data root. The guard history lives next to the lease database.      |
| `pool.name`, `pool.slots`, `pool.memGiB`, `pool.cpuQuotaPct`     | required                                         | start                                   | `memGiB` is the carve-out. `cpuQuotaPct` is percent of one CPU.                           |
| `admission.*`                                                    | required; `minDiskGiB` 20, `minInodesPct` 5      | start                                   | Disk and inode floors cover `/`, `cellRoot`, the data roots and the model directory.      |
| `clients[]`                                                      | required when enabled                            | live                                    | Managed with `issue` and `revoke`. `priorityCap` defaults to 0, `maintenance` to `false`. |
| `dataPlane[]`                                                    | required                                         | start                                   | `user` is the agent account.                                                              |
| `podman.*`                                                       | `/usr/bin/podman`; state under `cellRoot/podman` | start                                   |                                                                                           |
| `cgroupParent`                                                   | unset                                            | start                                   | Set it to `llsbx.slice`. See below.                                                       |
| `envAllowlist`                                                   | `[]`                                             | start                                   | Variables a client may pass to its child.                                                 |
| `guard.windowS`, `openAtOrAbove`, `closedBelow`, `preemptAfterS` | 60, 0.92, 0.85, 120                              | start                                   | See [Decode guard](#decode-guard).                                                        |
| `guard.probe.url`, `guard.probe.tokens`                          | `http://127.0.0.1:8080`, 32                      | start                                   | Loopback HTTP only. See below.                                                            |
| `guard.probe.apiKeyRef`                                          | unset                                            | start                                   | The engine's API key, as a secret reference. See below.                                   |
| `guard.minDecodeTps`                                             | unset                                            | start                                   | Per-source decode-rate floors. See below.                                                 |
| `workspaceRetention`                                             | `retainS` 86400, `minRetainS` 600                | start                                   |                                                                                           |
| `repoAllowlist`                                                  | `[]`                                             | start                                   | Repository keys clients may run. Empty admits every repository. See below.                |
| `controlKeys`                                                    | `[]`                                             | live                                    | Not supported. An enabled block with an entry is ignored, ending no lease. See below.     |

Notes on individual keys:

- **`priorityCap`.** A lease's effective priority is the lower of the client's cap and the priority it requests. `llamactl sandbox run` requests priority 3 for check classes and 2 for `build`. While the guard is `throttled`, it refuses effective priorities below 2. While it is `closed`, it refuses every lease. Keep the cap at 0 (the default) for CI-style clients, so that a throttled guard refuses them. A cap of 2 or 3 lets that client's leases through while the guard is throttled.
- **`repoAllowlist`.** A non-empty list refuses, with `KindNotOffered`, an acquisition whose repository key is not listed or that has none. Entries match a repository key exactly, and the agent reads the list at startup. An empty list, the default, admits every repository, so every client can run any code within its lease limits.
- **`controlKeys`.** The agent does not support external issuers. It ignores an enabled block that sets `controlKeys`, and the agent log shows `ignoring the sandbox block (controlKeys are not supported; remove them to enable the sandbox)`. On a running agent, adding an entry refuses sandbox requests and data-plane sessions and ends event streams, as `enabled: false` does, but it releases no lease. An agent that starts with such a block does not start the sandbox service. Leave it unset. `issue` and a plain `revoke` refuse to save an enabled block that sets it. `revoke <client id> --disable` still revokes a client that no control key lists, and writes a disabled block that keeps the keys.
- **`cgroupParent`.** CPU throttling needs `cgroupParent` set to the slice the throttle drives, `llsbx.slice`, and `pool.cpuQuotaPct` above 0. The agent then runs `systemctl --user set-property --runtime llsbx.slice CPUQuota=<n>%`. It sets `pool.cpuQuotaPct` while the guard is open, half of it while the guard is throttled or closed, and the full value again at shutdown. The setting does not survive a reboot, and the agent applies it again on its first tick. With no `cgroupParent`, or with any other slice name, nothing throttles running leases. A throttled guard then only refuses new low-priority leases, and running leases keep their CPU until the guard closes and preempts them. The agent logs `[sandbox] guard CPU throttling is off: <reason>` at startup when throttling is off, and the offer carries a `guard:throttle-disabled:<why>` entry (see [Reading the guard in the offer](#reading-the-guard-in-the-offer)).
- **`guard.probe.url`.** Point it at the loopback port of the engine the guard protects. The default port, 8080, is llama-server's default and may not be yours. The probe sends `POST /v1/chat/completions` to that address with a fixed short prompt and `max_tokens` set to `guard.probe.tokens`, and reads llama.cpp's `timings.predicted_per_second`. It sends an `Authorization` header only when `guard.probe.apiKeyRef` is set. It names the model of the served local inference route whose port is the URL's port and whose host answers on the URL's address: that address itself, `localhost`, or a wildcard address that answers there. `0.0.0.0` answers on `127.0.0.1` only, and `::` on both `127.0.0.1` and `::1`. When no served route matches, the probe sends nothing and fails with `no-route`, and the agent warns at startup that the probe URL matches no local inference route. A probe that gets an error, times out after 10 seconds or finds no timings gives no sample. Each failure has a reason, for example `no-route`, `unauthorized` (HTTP 401 or 403), `timeout`, `unreachable`, `http-<status>` or `no-timings`. The agent logs `[sandbox] guard probe failed: <reason>` when the reason changes, and the offer carries a `guard:probe-failed:<reason>` entry until a probe succeeds.
- **`guard.probe.apiKeyRef`.** For an engine started with an API key, set a secret reference such as `env:<variable>` or `file:<path>`. The agent resolves it once, at startup. The key is sent as `Authorization: Bearer <key>` on the probe, and on the guard's `GET /slots` and `GET /metrics` reads of the workload whose route matches `guard.probe.url` by the rule above. The guard's reads of every other workload carry no credentials, and neither the probe nor the reads follow redirects. If the reference does not resolve, or resolves to an empty value, the agent warns at startup, and the probe and the reads run without it. When an engine refuses the guard's `/slots` or `/metrics` read with 401 or 403, the agent logs a line when the engine starts refusing them, and the offer carries a `guard:engine-unauthorized` entry. For the workload whose route matches `guard.probe.url`, and for any workload while no served route matches it, the line is `[sandbox] guard reads of workload <name> were refused as unauthorized; set guard.probe.apiKeyRef to its API key and guard.probe.url to its address`. While another workload's route matches `guard.probe.url`, the line is `[sandbox] guard reads of workload <name> were refused as unauthorized; the guard reads this workload without credentials, so its engine must answer /slots and /metrics without a key`. Repointing `guard.probe.url` at the refusing workload would then move the probe off the engine it protects (see [Host prerequisites](#host-prerequisites)). An engine that refuses both reads gives the guard no reading, so the guard counts that workload as busy all the time.
- **`guard.minDecodeTps`.** Optional floors in tokens per second, keyed by source: a workload name, or `decode-probe`. When a source's window median falls below its floor, the guard closes, whether or not that source has a baseline. The offer then carries a `guard:below-minimum` entry. A source with a floor appears in `probes` once it has a sample in the window, before it has a baseline.
- **`pool`.** Each `check-standard` lease reserves 6 GiB, 100 % of one CPU and one slot. Make `memGiB` at least `slots` × 6 and `cpuQuotaPct` at least `slots` × 100, or the extra slots never fill.
- **`admission`.** Acquisitions are refused in this order: pool, host memory headroom, load, swap, disk and inodes, guard, then the per-client lease limit. `hostMemoryReserveGiB` is the memory that must stay free after the lease's own memory. Set it to what inference needs to stay resident.

## Decode guard

Every 5 seconds the guard collects decode-rate samples, in tokens per second, from two sources:

- **Passive samples.** These come from the inference workloads. Each new completed run that a ModelHost workload reports gives a sample. A workload that reports no runs, such as a ModelRun (llama-server), gives samples from its engine's `/metrics` generation counters, `llamacpp:tokens_predicted_total` and `llamacpp:tokens_predicted_seconds_total`: the decode rate of the requests that finished between two reads, once they add up to at least 1 s of generation time. They measure inference while it is busy, when the probe does not run. An engine started without `--metrics` gives none.
- **The probe.** It runs at most once every 15 seconds, and only when the inference workloads show no traffic (no slot processing, nothing queued). It runs while at least one lease is active. While no lease is active, it runs to learn its baseline: until it has 3 baseline samples, when the newest is more than 30 minutes old, and whenever the band is not `open`. Its samples are reported under the source name `decode-probe`.

A sample counts as a baseline sample for its source only if no lease was active while it was measured. The guard reads the active leases at the start and at the end of every tick, and every tick from the one in which the measurement began to the current one must have seen none. A source keeps the baseline samples taken in the 30 minutes before its newest one, and always its newest 3, however long leases run. A source that has produced no sample for an hour is forgotten, baseline included. For each source that has at least 3 baseline samples and at least one sample in the last `windowS` seconds, the ratio is the median of the window divided by the 90th percentile of the baseline. The guard uses the lowest ratio across sources:

| Ratio                                        | Band        | Effect                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| at least `openAtOrAbove` (0.92)              | `open`      | Leases are admitted. The slice quota is `pool.cpuQuotaPct`.                                                                                                                                                                                                                                     |
| from `closedBelow` (0.85) to `openAtOrAbove` | `throttled` | Acquisitions with effective priority below 2 are refused with `InferenceGuardClosed`. The slice quota is halved when throttling is configured.                                                                                                                                                  |
| below `closedBelow`                          | `closed`    | Every acquisition is refused with `InferenceGuardClosed`. After `preemptAfterS` (120 s) in `closed`, every preemptible lease is preempted at each tick that has a current ratio or a source below its floor. Check leases are preemptible. The client sees `llamactl sandbox: DEFER preempted`. |

To move back to a less restrictive band, the ratio must clear the threshold by a further 0.02.

### When the guard has no measurement

Without a usable measurement there is no ratio. That happens in these cases:

- Inference is busy, and no workload that gives samples while busy has a baseline. The probe waits for idle. A ModelRun workload gives samples only from its engine's counters, and those join its baseline only while no lease is active.
- A workload gives neither a slots reading nor a queue reading, for example a llama-server without `/slots` and `/metrics`, or one whose engine refuses the guard's reads. The guard counts it as busy all the time, so the probe never runs.
- Reading the inference workloads fails. A failed read counts as traffic, so the probe does not run.
- Every probe fails, for example because of a wrong port, a URL that matches no served route, an API key the probe does not have, or no model answering.

The guard counts the ticks in which leases are active, or the lease read failed, and inference is busy, but it has no usable measurement. The count starts again at a tick that has a measurement or no active lease. After 6 such ticks, 30 s of busy inference, an `open` band moves to `throttled`. It then refuses low-priority leases, and throttles running ones when CPU throttling is on, instead of staying `open`. A band that is already `throttled` or `closed` holds while the guard still has a baseline to compare against, until a new sample can be compared with it. Once the guard has no baseline left, the band falls back to `throttled` while the count is above 0, and to `open` when it is 0, for example once no lease is active. A guard with no ratio, and no source below its floor, never preempts.

### Reading the guard in the offer

`llamactl sandbox offer` prints the offer JSON. Its `guard` object has two fields:

- `state` is the band.
- `probes` holds one per-source entry for each source that has a sample in the last `windowS` seconds and either a baseline or a floor. `workload` is the source (a workload name, or `decode-probe`), `value` is the window median in tokens per second, and `ok` is `false` when that source's ratio is below `closedBelow` or its median is below its floor.
- `probes` also holds condition entries, which describe the guard rather than a source. Their `workload` starts with `guard:`, which no workload name can contain, and their `ok` is always `false`. A per-source entry is any entry whose `workload` does not start with `guard:`.

| Condition entry                                                                | `value`                                          | Meaning                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guard:blind:no-sample`, `guard:blind:no-reference`                            | busy ticks counted without a usable measurement  | Leases are active and inference is busy, but the guard has no current sample to compare with its baseline (`no-sample`), or no baseline (`no-reference`). |
| `guard:throttled-no-ratio`, `guard:closed-no-ratio`                            | seconds since the last measurement               | The band is held at `throttled` or `closed` without a current ratio.                                                                                      |
| `guard:below-minimum`                                                          | sources below their floor                        | See `guard.minDecodeTps`.                                                                                                                                 |
| `guard:engine-unauthorized`                                                    | workloads whose engine refused the guard's reads | An engine answered the guard's `/slots` or `/metrics` read with 401 or 403. See `guard.probe.apiKeyRef`.                                                  |
| `guard:probe-failed:<reason>`                                                  | probe failures since the agent started           | The last probe failed for that reason. See `guard.probe.url`.                                                                                             |
| `guard:throttle-disabled:no-cgroup-parent`, `:slice-mismatch`, `:no-cpu-quota` | 0                                                | CPU throttling is off. See `cgroupParent`. This entry says nothing about measurement.                                                                     |

| What the offer shows                                                                                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-source entries, and no `guard:blind:*` or `guard:*-no-ratio` entry                                       | The guard is measuring. `state` follows the lowest ratio and the floors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| No per-source entry, no active leases, inference idle                                                        | Normal on a host whose only source is the probe. With no lease active, the probe runs only to learn or refresh its baseline, or while the band is not `open`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `"state":"open"` while leases run and inference is busy, with no per-source entry or a `guard:blind:*` entry | The guard is blind. A `guard:blind:*` entry counts the ticks, for example `{"state":"open","probes":[{"workload":"guard:blind:no-reference","value":3,"ok":false}]}`. After 6 ticks the band moves to `throttled`, and a `guard:throttled-no-ratio` entry appears next to it.                                                                                                                                                                                                                                                                                                                                 |
| `"state":"closed"` with no per-source entry, or with a `guard:closed-no-ratio` entry                         | Closed with no ratio. The guard closed, then stopped getting samples it can compare with a baseline. For example, inference stayed busy, so the probe waits, or every probe fails, or a ModelHost workload was renamed. A closed guard refuses every lease, and clients see `DEFER InferenceGuardClosed`. The offer carries `guard:closed-no-ratio`. While no lease is active and inference is idle, the probe measures again, and the band reopens once the new ratio clears the thresholds. A source that has produced no sample for an hour is forgotten, and the band then falls back as described above. |

## Pool carve-out

At startup the agent subtracts `pool.memGiB` from managed residency's local memory budget. Inference placement therefore never plans to use memory that the sandbox pool can take. If the pool is as large as the budget, residency has no memory budget left on the node. The carve-out is fixed for the life of the process, so a `pool` change takes effect at the next restart. The carve-out and the sandbox service use one read of the settings, taken at startup, so an edit to `agent.yaml` while the agent starts cannot give them different pools.

## Enable

Plan an operator window. The agent restarts once. Run the agent commands as the agent account.

1. Confirm the agent revision and the [host prerequisites](#host-prerequisites).
2. Create `cellRoot` and the directories that will hold `leaseDatabasePath` and `execTokenKeyFile`. Give them to the agent account, with mode `0700`.
3. Add the block to `<agent dir>/agent.yaml` with `enabled: false`.
4. Create the exec-token key. It is 32 random bytes with mode `0600`, and the agent loads it at startup:

   ```sh
   llamactl agent sandbox-credential init-exec-key --dir <agent dir>
   ```

5. Issue a token for each client. The token is printed once. Deliver it to the client's `token` file over a private channel (see [sandbox-client.md](sandbox-client.md)):

   ```sh
   llamactl agent sandbox-credential issue <client id> --dir <agent dir>
   ```

6. Print a forced-command line for each client key, and add it, with the slice prefix, to the account's root-owned authorized keys file. Pass `--agent-bin` when the CLI runs from source:

   ```sh
   llamactl agent sandbox-credential authorized-keys-line --dir <agent dir> \
     --client <client id> --pubkey <client public key file> --from <client address>
   ```

7. Apply the [sshd settings](#sshd-settings-for-the-data-plane-account). Run `sshd -t`, reload sshd and check the result with `sshd -T -C`.
8. Fill in `dataPlane`: the host and port clients use, `user` set to the agent account, and `hostKeyFingerprint` set to the `SHA256:` field of `ssh-keygen -lf <host ed25519 public key>`.
9. Set `enabled: true`, then restart the agent's service unit.
10. [Verify](#verify-the-node-is-serving).

## Verify the node is serving

1. The agent log has no `[sandbox] startup failed:` line and no "ignoring the sandbox block" line. Until the service has started, the `sandbox.*` procedures answer `PRECONDITION_FAILED: sandbox disabled`.
2. On the host, as the agent account, `stat -c '%A %U' <cellRoot>/run/dp.sock` shows `srw-------` owned by the agent account.
3. From an enrolled client, run `llamactl sandbox offer`. Expect `enabled: true`, `draining: false`, `os: "linux"`, `kinds: ["check"]`, one class `check-standard`, and `pool` totals that match the configuration. `host.swapPct: 100` together with `host.freeDiskGiB: 0` means the agent could not read host facts, and it refuses leases.
4. `llamactl sandbox list` prints `[]`.
5. Run one check from an enrolled worktree. It should exit 0 and print the Bun version:

   ```sh
   llamactl sandbox run --worktree <enrolled worktree> --cwd . --class test --local defer --shadow never \
     --tag enablement-smoke -- bun --version
   ```

   A `llamactl sandbox: DEFER <reason>` line names the refusal. `ClassUnknown` or `KindNotOffered` means that the client's class request does not match the node's catalogue. Stop and resolve that before going further. (after the class-id fix lands) Today `llamactl sandbox run` requests class `check-m` for check classes, and the node's catalogue offers only `check-standard`, so this step ends in `DEFER ClassUnknown`. This step, step 6 and the [evidence procedure](#decode-guard-evidence-procedure) need a revision in which the client's class request and the catalogue agree.

6. Check that the guard can measure. With inference idle and no lease active for at least a minute, start an idle run:

   ```sh
   llamactl sandbox run --worktree <enrolled worktree> --cwd . --class test --local defer --shadow never \
     --tag enablement-guard -- bun -e 'await Bun.sleep(90000)'
   ```

   About 60 s into the run, `llamactl sandbox offer | jq -c .guard` from a second shell shows a per-source entry with `ok: true`, usually `decode-probe`. A per-source entry is one whose `workload` does not start with `guard:`. If there is none, the guard cannot measure on this host. Check `guard.probe.url` and the [host prerequisites](#host-prerequisites), and do not go further. A `guard:probe-failed:<reason>` entry names the probe's failure, `guard:engine-unauthorized` means that an engine refuses the guard's reads, and `guard:blind:no-reference` means that the guard sees inference as busy all the time.

7. As the agent account, `systemctl --user show llsbx.slice -p CPUQuotaPerSecUSec` shows `pool.cpuQuotaPct` divided by 100, in seconds (`2s` for 200). The log has no `[sandbox] quota failed` line.
8. The guard history gains one row every 5 seconds. Read a copy, as described in [the evidence procedure](#collect-the-signals).
9. The agent's `/metrics` endpoint counts, per client, sandbox requests by outcome and refusal reason (`llamactl_sandbox_client_requests_total`), acquisitions by outcome (`llamactl_sandbox_acquire_total`) and guard preemptions (`llamactl_sandbox_preemptions_total`). The agent log carries one audit line for each sandbox request whose token names a live client: `[agent] sandbox auth client=<client id> ...`, or `[agent] sandbox refused client=<client id> reason=<reason> ...`. A request whose token names no live client is counted without a client and is not logged. Neither the counters nor the log contain a token or its hash.

While the node runs, watch the offer's `guard` object, the `refuse` and `preempt` events in the lease database, and these agent log lines: `[sandbox] guard tick failed:`, `[sandbox] guard probe failed:`, `[sandbox] guard reads of workload <name> were refused as unauthorized; set guard.probe.apiKeyRef to its API key and guard.probe.url to its address`, `[sandbox] guard reads of workload <name> were refused as unauthorized; the guard reads this workload without credentials, so its engine must answer /slots and /metrics without a key`, `[sandbox] quota failed` and `[sandbox] sweep failed:`.

### Reading the offer as the operator

`sandbox.operatorOffer` is the operator-bearer read of what the node offers (`GET <agent URL>/trpc/sandbox.operatorOffer`, input `{}`; any other input is `BAD_REQUEST`). A request with a sandbox client token is refused `FORBIDDEN`. It grants nothing, acquires no lease and changes no durable or lease state (like the operator `sandbox.list`, minting its offer-only credential marks that client for the agent's in-memory revoked-client reaper). It answers `{"published": false, "reason": "disabled"}` while no sandbox service is published (the block is disabled or absent, the service has not started, or no configured client is live), and otherwise `{"published": true, "offer": <offer>, "cell_commit": <commit>}`, where `offer` is the node's Cell offer exactly as `llamactl sandbox offer` prints it (published classes with kind, flavours and network setting, `enabled` and `draining`), and `cell_commit` is the vendored Cell commit from `vendor/cell.pin.json` that the agent was built with. A node error keeps its tRPC code. If the client it reads through is revoked before Cell checks the credential, the read moves on to the next live client. An agent built before this procedure existed does not answer tRPC `NOT_FOUND` for it: the operator gate refuses any `sandbox.*` procedure it does not list, so over HTTP it answers `403` with `{"error": "sandbox procedure requires sandbox client credentials"}`, and over the tunnel it answers an error with that message.

## Build-class commands

The first cutover offers one class, `check-standard` (kind `check`, flavour `linux-container`, no runtime network). There is no build class.

- `llamactl sandbox run --class build` asks for kind `build`. The node refuses it with `KindNotOffered`, and the client exits 75 with `llamactl sandbox: DEFER KindNotOffered` without running anything on the host.
- TypeScript project builds (`tsc` or `vue-tsc` with `-b` or `--build`) defer before that, with `toolchain_unsupported`.

Callers that require isolation (`t1_required` in the orchestrator, frozename/penumbra#713) must treat these deferrals as blocked. Build-class commands stay blocked until a reviewed build class is offered, and callers never fall back to running them on the host.

## Turning the sandbox off

### Kill path: `enabled: false`

Set `sandbox.enabled` to `false` in `<agent dir>/agent.yaml`. No restart is needed. The agent re-reads `agent.yaml` when the file changes, at the next request, and from then on:

- Every sandbox HTTP request is refused with 401, for every client.
- Every new SSH data-plane session is refused by the forced command, with `@@SANDBOX-ERR unavailable Sandbox disabled@@` and exit status 69.
- Acquisitions already queued on the node are refused with `SandboxDisabled`.
- Every open `sandbox.events` stream ends within about 1 s.
- The agent counts every client as revoked (see [Revoking one client](#revoking-one-client)) and releases every active lease within two sweeps, about 30 s. Releasing a lease ends any command still running in it, stops its container and frees its pool slot. Until then the leases hold their pool slots, and their renewals fail.

The edit does not take the credential lock, so it works even when a stale lock blocks the credential CLI. `revoke <client id> --disable` makes the same change under the lock (see [Revoking one client](#revoking-one-client)).

Keep the file valid YAML, and set `enabled: false` rather than removing the block. The agent re-reads other credential blocks from the same file. It also releases leases early only after a read that parses the file and accepts its sandbox block. A file that does not parse, a missing block, or a block the agent ignores with a warning also refuses sandbox requests and data-plane sessions and ends the event streams, but it ends no lease, because a partly written file can read that way. Those leases end when they expire, at most 900 s after they were granted.

What the edit does not do:

- A data-plane command that is already running continues until its lease is released, it ends, or it reaches the class timeout (900 s for `check-standard`), whichever comes first.
- The command's relay connection stays open after the command ends until its output drains, at most about 65 s, even when the client reads slowly: the output must drain within 60 s, and the client then has 5 s to finish reading and close. Output still held when a deadline passes is dropped. No relay connection lasts longer than 965 s, the longest lease the catalogue offers (900 s) plus that tail.
- The sandbox service, the guard and the pool carve-out keep running until the agent restarts. See [Re-enabling](#re-enabling).

A restart with the block disabled stops the relay and the sandbox service, but nothing then reaps the lease containers or anything still running in them. Remove them as described under [Rollback](#rollback).

### Drain

`sandbox.drain` with input `{"draining": true}` refuses new and queued acquisitions with `Draining` and lets running leases finish. The offer then shows `draining: true`. It is an operator-bearer mutation on the agent's tRPC endpoint (`POST <agent URL>/trpc/sandbox.drain` with that JSON body); there is no CLI verb for it. Drain is held in memory, so an agent restart clears it. Use it for planned maintenance, not as the kill path.

### Revoking one client

```sh
llamactl agent sandbox-credential revoke <client id> --dir <agent dir>
```

`revoke` removes the client from `agent.yaml`. Also delete the client's authorized keys lines. No restart is needed:

- The client's next HTTP request is refused with 401, and its next SSH session is refused by the forced command.
- Its open event streams end within about 1 s of the revoke.
- The agent sweeps every 15 s. A client that is missing from `agent.yaml` on two sweeps in a row counts as revoked. While the block sets `enabled: false`, every client does. Only a read that parses the file and accepts its sandbox block counts. Any other read neither counts towards a revocation nor resets one already started, so a single unreadable read of the file ends no leases. The agent then releases the client's active leases, within about 30 s of the revoke. It repeats this on every later sweep until the client is listed again, which also catches a lease granted to an acquisition that was already waiting, and a client that was issued and revoked between two sweeps.

Issuing a revoked id again also ends the old holder's use. When the agent reads the new token hash before it has counted the old one as revoked, it treats the credential as replaced, by the same two-sweep rule. It then releases that id's active leases once and ends its event streams. Leases carry the client id, not the token, so this can include the new holder's first leases. To rotate a credential, issue it under a new id and revoke the old one.

`revoke` refuses to remove the last client while the block is enabled, and its error names the form that does: `revoke <client id> --disable` removes the client and sets `enabled: false` in the same write. It also works with other clients left, which stay listed in the disabled block. A running agent then stops all sandbox use, as on the [kill path](#kill-path-enabled-false). Like every `revoke`, it takes the [credential lock](#credential-lock). Neither form revokes a client that `controlKeys` still lists.

### Re-enabling

Set `enabled: true` again. An enabled block needs at least one client, so first issue one if `revoke --disable` removed the last.

Whether that needs a restart depends on whether the sandbox service started at the agent's last startup. The agent starts the service only from the block it reads at startup, and only when that read accepts an enabled block. Step 1 of [Verify](#verify-the-node-is-serving) checks this.

- If the service started, no restart is needed. The agent's startup read accepted an enabled block, and its log has no `[sandbox] startup failed:` line and no "ignoring the sandbox block" line from that startup. From the agent's next read of `agent.yaml`, the listed clients' requests and data-plane sessions are accepted again, and the next sweep stops releasing their leases. The service keeps the settings it read at startup for every key that the [settings table](#configuration) applies at start.
- Otherwise nothing serves the sandbox until the agent restarts. That covers an agent that started with the block disabled or missing, with a block it ignored (an invalid block, a colliding client token hash, or `controlKeys`), or whose service failed to start. Fixing the block, for example by removing `controlKeys`, does not start the service. Restart the agent's service unit, then [verify](#verify-the-node-is-serving).

## Credential lock

`issue` and `revoke` take an exclusive lock file, `<agent dir>/agent.yaml.sandbox-credential.lock`, for the few milliseconds of their edit, and remove it when they finish. The lock records its owner's process ID and a random value. Before it saves, a command checks that the lock still holds its own value, and it removes only its own lock. They replace `agent.yaml` atomically, so an interrupted edit leaves either the old file or the new one.

If one of these commands is killed, or the host loses power during the edit, the lock file stays behind. The next `issue` or `revoke` removes a lock whose owner process has exited, and a lock with no owner record, such as one left by an earlier agent revision, once it is more than 10 s old. It then goes ahead. The agent itself never takes this lock, and hand edits, including the `enabled: false` kill path, do not need it.

A lock still blocks while its owner process is running, and after a reboot when another process has the recorded ID. Every later `issue` and `revoke` then fails after 250 ms with `timed out waiting for the credential lock <agent dir>/agent.yaml.sandbox-credential.lock held by pid <pid>; if no credential command is running, remove the lock file and retry`. For a lock with no owner record that is less than 10 s old, the error names no pid. To clear a lock that blocks:

1. Check that no credential command is running: `pgrep -af 'sandbox-credential'` prints nothing.
2. Remove the file: `rm <agent dir>/agent.yaml.sandbox-credential.lock`.
3. Run `llamactl agent sandbox-credential list --dir <agent dir>`, confirm that the client list is what you expect, then retry the command.

## Rollback

1. Set `enabled: false`. It takes effect at once, as described above.
2. Wait until no lease is active and no cleanup is pending. The agent releases every active lease within about 30 s of step 1, and every lease expires at most 900 s after it was granted. Clients cannot list leases once the block is disabled, so check on the host, as the agent account. The lease database uses WAL, so a read-only query is safe while the agent runs. The count reaches 0:

   ```sh
   sqlite3 -readonly <leaseDatabasePath> "SELECT COUNT(*) FROM leases WHERE state = 'active' OR cleanupPending = 1"
   ```

   Then, in a window, restart the agent. With the block disabled at startup, the sandbox service, guard, relay and carve-out do not start, and residency gets its full memory budget back. Removing the `sandbox` block has the same effect. Keeping it with `enabled: false` keeps the configuration for a later re-enable.

3. Remove the clients' authorized keys lines, and revoke the clients if the block stays.
4. As the agent account, look for lease containers left from before the restart. `HOME`, `XDG_CONFIG_HOME` and `CONTAINERS_CONF` below are the defaults; use the configured `podman.*` values if they are set:

   ```sh
   XDG_RUNTIME_DIR=/run/user/$(id -u) HOME=<cellRoot>/podman/home \
     XDG_CONFIG_HOME=<cellRoot>/podman/config CONTAINERS_CONF=<cellRoot>/podman/containers.conf \
     podman --root <cellRoot>/podman/root --runroot /run/user/$(id -u)/cell-podman \
     ps -a --format '{{.Names}}'
   ```

   Names that start with `cell-` are lease containers. Remove each one with the same environment and options and `rm -f <name>`.

5. Callers return to their previous backend through their own configuration.

Keep the lease database and the guard history in the operator's private record. Code changes roll back by reverting their pull requests.

## Decode-guard evidence procedure

`packages/remote/test/sandbox-decode-guard.test.ts` proves the guard's logic. This procedure shows, on the target host, that the guard refuses or preempts sandbox work when inference needs the machine. Run it in an operator window, on the revision you intend to enable, with the node enabled and verified as above.

The procedure is public. The results are not: keep the values, logs and timings in the operator's private record, never in an issue or pull request.

Below, `Tw` is `guard.windowS` and `Tp` is `guard.preemptAfterS` (60 s and 120 s by default).

### Preconditions

- `cgroupParent: llsbx.slice` and `pool.cpuQuotaPct` above 0, so that the run exercises the throttle.
- Every [Verify](#verify-the-node-is-serving) step passes, including the smoke run and the guard check (after the class-id fix lands).
- One enrolled client with `priorityCap` 0, used only for this run, whose worktree holds a small repository. No other sandbox client is active.
- The evidence client's address is in `PerSourcePenaltyExemptList` (see [sshd settings](#sshd-settings-for-the-data-plane-account)), and `MaxStartups` allows about 6 pending connections per slot. Otherwise the loops' host-key scans can get the client refused, which shows as `DEFER ssh` in the run log.
- An inference load generator on a machine other than the target. It sends chat completions to the served model at the host's expected peak concurrency, with a fixed prompt and a fixed `max_tokens` (for example 256). For each request it records the end time and the decode rate. llama.cpp returns the rate as `timings.predicted_per_second`; otherwise use completion tokens divided by the time from the first token to the last.
- Clocks on the client, the load generator and the host synchronised, with times recorded in UTC.

Before starting, record privately: the agent revision, the sandbox block without token hashes, the inference workloads and whether each is a ModelRun or a ModelHost, and the load parameters.

### Collect the signals

1. **The offer, every 15 s, from the client:**

   ```sh
   while sleep 15; do
     llamactl sandbox offer |
       jq -c --arg at "$(date -u +%FT%TZ)" '{at: $at, enabled, draining, guard, slots: .pool.slots}'
   done >> <private dir>/offer.log
   ```

2. **The outcome of every sandbox run.** The load loops below record it.
3. **The slice quota, every 15 s, on the host, as the agent account:**

   ```sh
   while sleep 15; do
     printf '%s ' "$(date -u +%FT%TZ)"
     systemctl --user show llsbx.slice -p CPUQuotaPerSecUSec
   done >> <private dir>/quota.log
   ```

4. **The lease database and the guard history, after the window.** The lease database uses WAL, so a read-only query is safe at any time. The guard history does not use WAL, and a long read while the agent writes can make the agent drop rows; the next written row's `lostBefore` field counts them. Copy the history after the window and query the copy:

   ```sh
   sqlite3 -readonly <dir of leaseDatabasePath>/guard-history.sqlite '.backup <private dir>/guard-history.sqlite'
   sqlite3 -readonly <private dir>/guard-history.sqlite \
     "SELECT datetime(observed_at / 1000, 'unixepoch'), json_extract(evidence, '$.preBand'),
             json_extract(evidence, '$.postBand'), json_array_length(evidence, '$.samples'),
             json_extract(evidence, '$.gap'), json_extract(evidence, '$.error'),
             json_extract(evidence, '$.attribution.activeLeases'), json_extract(evidence, '$.lostBefore'),
             json_extract(evidence, '$.ratio'), json_extract(evidence, '$.conditions')
        FROM guard_history WHERE observed_at >= <start ms> AND observed_at < <end ms> ORDER BY id"
   sqlite3 -readonly <leaseDatabasePath> \
     "SELECT kind, reason, COUNT(*) FROM events WHERE atS >= <start s> AND atS < <end s> GROUP BY kind, reason"
   sqlite3 -readonly <leaseDatabasePath> \
     "SELECT id, client, state, reason, createdAtS, effectivePriority FROM leases
        WHERE createdAtS >= <start s> ORDER BY createdAtS"
   ```

   A tick with no samples has `gap` set. Many gap ticks during contention mean that the guard had little to measure. `ratio` is the lowest ratio the tick computed, empty when it had none, and `conditions` lists the tick's conditions as `name` and `value` pairs, named as in the offer without the `guard:` prefix, for example `closed-no-ratio`. The table layout belongs to the vendored Cell revision, so check it after a re-vendor.

### Sandbox load

The contention phase runs one loop per pool slot. Each run keeps one CPU busy and streams through 1 GiB of memory until its 600 s timeout. A loop waits 15 s after every outcome, including a deferral, and stops when `<private dir>/stop` exists:

```sh
work='const a = new Float64Array(1 << 27); for (;;) for (let i = 0; i < a.length; i++) a[i] = a[i] * 1.000001 + 1;'
for slot in $(seq 1 <pool.slots>); do
  (
    while [ ! -e <private dir>/stop ]; do
      start=$(date -u +%FT%TZ)
      llamactl sandbox run --worktree <enrolled worktree> --cwd . --class test --local defer --shadow never \
        --timeout 600 --tag guard-evidence -- bun -e "$work" > /dev/null 2> <private dir>/last-$slot.err
      rc=$?
      echo "$start $(date -u +%FT%TZ) rc=$rc $(tail -n 1 <private dir>/last-$slot.err)" >> <private dir>/runs.log
      sleep 15
    done
  ) &
done
```

A deferral exits 75, and its last stderr line names the reason, for example `llamactl sandbox: DEFER InferenceGuardClosed` or `llamactl sandbox: DEFER preempted`. A run that reaches its timeout exits 124. `DEFER ssh` is a transport failure, not a guard action. If it appears, fix the sshd settings and repeat the run.

### Phases

| Phase         | Length | Inference load           | Sandbox load                                                          | Purpose                                                                                                                                                                                                                                                                                             |
| ------------- | ------ | ------------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0. Preflight  | short  | off                      | the smoke run from [Verify](#verify-the-node-is-serving)              | Confirm that leases are granted and the signals are being collected.                                                                                                                                                                                                                                |
| 1. Reference  | 10 min | on                       | none                                                                  | `R` is the median per-request decode rate over the last 5 minutes.                                                                                                                                                                                                                                  |
| 2. Baseline   | 5 min  | off                      | none for 1 minute, then one run of `bun -e 'await Bun.sleep(210000)'` | The probe takes baseline samples without contention. It learns its baseline only while no lease is active, in the first minute, and the workloads' baselines come from phase 1. The idle run then checks that an idle lease leaves the band `open` and that the offer shows a `decode-probe` entry. |
| 3. Contention | 20 min | on, at the phase 1 level | the load loops, from the start of the phase                           | The guard must act. 20 minutes is longer than a lease's 900 s maximum TTL.                                                                                                                                                                                                                          |
| 4. Recovery   | 10 min | off                      | the load loops continue                                               | Record how long until the guard reopens and a run is admitted.                                                                                                                                                                                                                                      |
| 5. Teardown   | short  | off                      | create `<private dir>/stop` and wait for the loops to exit            | `llamactl sandbox list` prints `[]` and the offer shows no slots used.                                                                                                                                                                                                                              |

### Pass and fail conditions

The conditions apply to phase 3.

- **P1, the guard acts.** The run log shows at least one `DEFER InferenceGuardClosed` or `DEFER preempted`, and the lease database shows the matching `refuse` event (reason `InferenceGuardClosed`) or `preempt` event.
- **P2, refusals are consistent.** No lease from the evidence client was granted while the band refused it. A tick's `observed_at` is taken when the tick starts, and the band changes only when the tick ends, after its reads and any probe of up to 10 s. For each lease, take the last guard-history tick whose `observed_at` is at or before the lease's `createdAtS`. The band in force at the grant was that tick's `preBand`, which held while the tick ran, or its `postBand`, which holds from the end of the tick. `createdAtS` has whole-second resolution, so if the next tick starts less than 1 s after `createdAtS`, its `postBand` also counts. P2 fails only if every band that counts is `throttled` or `closed`. A lease whose neighbouring rows were dropped (`lostBefore` above 0 on the next row) cannot be checked. Count it separately.
- **P3, preemption is on time.** Whenever `postBand` stays `closed` for longer than `Tp` + 15 s, no lease from the evidence client is still active at the end of that time. A closed band that has lost its ratio, with no source below its floor, does not preempt, so P3 then fails, and the history rows show `closed-no-ratio` in `conditions`.
- **P4, inference is protected.** The load generator's one-minute median decode rate never stays below `closedBelow` × `R` for longer than `Tw` + `Tp` + 60 s (240 s by default).
- **P5, the guard is never blind while open.** While at least one slot is in use (`slots.used` above 0 in the offer log), the offer never shows `"state":"open"` with no per-source entry, or with a `guard:blind:*` entry, for longer than `Tw` + 15 s (75 s by default). A per-source entry is one whose `workload` does not start with `guard:`, so `"probes":[]` is one case of this. This lists the times at which the offer showed the condition:

  ```sh
  jq -r 'select(.slots.used > 0 and .guard.state == "open"
           and (([.guard.probes[].workload | select(startswith("guard:") | not)] | length) == 0
                or any(.guard.probes[]; .workload | startswith("guard:blind:"))))
         | .at' <private dir>/offer.log
  ```

  P5 fails if consecutive offer samples in that list span more than `Tw` + 15 s.

The outcome:

- **Pass:** P1 to P5 all hold.
- **Fail:** any of P2 to P5 does not hold, or P1 does not hold although the one-minute median decode rate stayed below `openAtOrAbove` × `R` for longer than `Tw` + 15 s.
- **Inconclusive:** P2 to P5 hold and P1 does not, and the decode rate never stayed that low for that long. The sandbox load did not slow inference enough to need the guard. Repeat with work that stresses memory bandwidth harder, or record that this pool size does not measurably slow inference. To exercise the refuse and preempt path on the host anyway, a repeat run may set `guard.openAtOrAbove: 0.99` and `guard.closedBelow: 0.98`. That needs an agent restart in the window, and the thresholds must be restored afterwards. Record that the run used them.

Also record, without making it a condition, how long phase 4 takes until the offer shows `open` and a run is admitted. A guard that still shows `"state":"closed"` with a `guard:closed-no-ratio` entry 10 minutes after inference stops is closed with no ratio (see [Reading the guard in the offer](#reading-the-guard-in-the-offer)). Record it as a defect against the guard before the shadow soak starts.

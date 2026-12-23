# Sandbox client

`llamactl sandbox` submits checks from an enrolled Git worktree to one Cell node. Place `sandbox` immediately after `llamactl`. Leading global options return usage status 64.

Enabling, verifying and turning off the node side on a Linux agent is covered in [sandbox-production.md](sandbox-production.md).

```text
llamactl sandbox run --worktree <absolute> --cwd <relative-or-dot> --class <test|typecheck|lint|build> --local defer --shadow never [--timeout <seconds>] --tag <tag> -- <child argv...>
llamactl sandbox offer
llamactl sandbox list
llamactl sandbox release <lease-id>
```

Keep the literal `--` separator. A tag or child argument can be empty or resemble a global option. An optional timeout is a positive whole number of seconds. The SDK applies the granted limit.

The SDK checks run usage first. TypeScript project builds using `tsc` or `vue-tsc` with `-b` or `--build` defer with `toolchain_unsupported`. Then `PENUMBRA_REMOTE_HEAVY=0` or the private `remote-heavy.disabled` file defers with `disabled`, before node metadata is read. An unenrolled worktree defers with `repo_not_allowed` before the first node request.

Deferrals exit 75 and finish stderr with `llamactl sandbox: DEFER <reason>`. Internal setup failures use `client_error`. Completed children retain their exit status, including 64, 75 and 124. A remote timeout has the SDK's `sandbox-exec:` timeout marker. A child that exits 124 on its own has no timeout marker. When dependency preparation completes, the SDK writes its cache marker before child output. During an active exec, the SDK forwards SIGTERM when the node advertises and grants it, then releases the lease.

## State provisioned by D47

D47 provisions `~/.config/llamactl/sandbox` as a directory owned by the invoking user with mode `0700`. Each state file is a regular file owned by that user with mode `0600`.

| File                    | Contents                                                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.json`           | The SDK's `{client, repositories: [{worktree, repoKey, untracked?}], execEnv?}`. Worktrees are absolute and matched individually. `untracked` contains exact repository-relative paths.            |
| `node.json`             | One `{endpoint, spkiPin, ca?, sshBinary}` object. The endpoint is an HTTPS tRPC mount, normally `/trpc`. The pin is `SHA256:` followed by the unpadded base64 SHA-256 digest of the leaf DER SPKI. |
| `token`                 | The dedicated `ll_sbx_` sandbox bearer. One trailing newline is accepted.                                                                                                                          |
| `id_ed25519`            | The SSH identity for this sandbox client.                                                                                                                                                          |
| `remote-heavy.disabled` | Optional empty file that defers runs on this workstation.                                                                                                                                          |

Set `ca` to PEM CA certificates for a private trust root. Set `sshBinary` to the absolute path to the SSH executable. The SDK invokes `ssh-keyscan` beside that executable and verifies the host key against the grant. Only `execEnv` supplies explicit child environment values. The CLI reads the bearer from the dedicated file and leaves provisioning to D47.

The filesystem adapter opens each path component relative to a held directory descriptor and refuses symlink traversal. Source metadata may describe a final symlink as a link. Private files for SSH are created with mode `0600` in fresh directories and cleaned up through held descriptors on success or callback failure. OpenSSH receives ordinary pathnames for the identity and temporary host-key files, so the state directory and its ancestors must remain under trusted ownership and stay in place while a command runs. The adapter supports macOS and glibc Linux. The local filesystem tests ran on macOS arm64.

## Diagnostics

`offer` prints validated offer JSON. `list` requests leases for the configured client and refuses a response containing another client's lease. `release` sends a single SDK release request and succeeds silently with status 0.

Diagnostic queries validate the node hostname and SPKI pin before sending the bearer. They accept an explicitly configured private CA, refuse redirects and proxies, and impose a five-second deadline and a 1 MiB decoded response limit. Guard history is a D31b follow-up.

## Worktree and snapshot scope

D34 accepts ordinary enrolled Git worktrees. D49 requires an independent immutable-snapshot integration. The reconnaissance negative controls were an enrolled original worktree with a different snapshot path, which deferred with `repo_not_allowed`, and enrollment of the exact snapshot directory without Git metadata, which deferred with `client_error`. Both made zero node requests.

Keep those two negative controls. The positive cross-project test must reach fake acquire with the expected `repoKey`, transfer the captured bytes after the original worktree changes, exclude unapproved files and clean up the snapshot.

## Verification

The [exit-table test](../packages/cli/test/sandbox-exit-table.test.ts) enumerates all 57 unique IDs and verifies 52 SDK exit rows and five SDK runner rows. It maps each ID to CLI-reachable evidence, an interpreter-only case, or a caller-side event. The fake-node tests replay reachable child outcomes and cover CLI usage and setup directly, since the fixture table also describes legacy clients. The exact project-build rows are interpreter inputs where their expected completed exit cannot come from D34. The CLI probes exercise the guard refusal and typecheck timeout using a supported non-project-build typecheck.

Commands, with Bun 1.4.3 first on `PATH` and temporary test state:

```bash
bun install --frozen-lockfile --offline --linker=isolated
(cd packages/cli && bun test ./test/sandbox-{cli,filesystem,exit-table,startup}.test.ts ./test/dispatcher.test.ts)
(cd packages/remote && bun test ./test/worker-rpc-install.test.ts)
bun run typecheck
bun run typecheck:strict
bun scripts/lint/no-cross-package-relative.ts
bun run secrets:scan
```

For post-commit verification, run the individual commands above from the repository root. The timing results below are from the initial build, before the helper ordering fix.

The worker RPC regression suite passed 31 tests. The package typecheck, strict typecheck, cross-package import check and secret scan passed independently.

The [startup test](../packages/cli/test/sandbox-startup.test.ts) compiles `bin.ts` to a temporary executable with `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`. It times 30 sequential fresh processes from spawn to captured exit, including the first execution of the compiled file, under a private temporary home. Each sample runs the valid `sandbox run` invocation with the environment disable switch. The test checks the build, exit code, stdout, stderr, and that all 30 samples are positive finite values.

Under the operator-approved D34 reporting rule, the test always displays the samples in execution order, the median, and the maximum. It reports how many launches took 150 ms or longer and prints a warning for any misses. A PR may proceed when the test assertions pass, with a performance follow-up before D48 if the target was missed.

The first timing run, on an Apple M4 with Darwin 27.2.0 arm64 and Bun 1.4.3, recorded these elapsed milliseconds in execution order.

```text
740.30, 97.16, 100.92, 98.32, 100.86, 101.36, 113.45, 97.59, 98.21, 97.60,
99.79, 99.06, 99.34, 119.33, 111.08, 109.06, 114.20, 118.89, 120.58, 117.37,
112.40, 126.38, 138.21, 164.25, 127.19, 124.10, 115.05, 112.90, 122.85, 125.56
```

The median was 113.17 ms and the maximum was 740.30 ms. Two samples exceeded the 150 ms target.

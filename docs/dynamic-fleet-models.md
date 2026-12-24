# Dynamic fleet models

Operator guide for the large-GPU candidate fleet: catalog metadata,
residency exclusion, qualification and promotion, the exclusive-window
runbook, and the download/rollback procedure. This extends the existing
catalog, router and workload lifecycle — it is not a parallel registry
(refs #522 and #273).

Open items:

- The 8-state residency lifecycle and the exclusive-group decisions ship
  as a pure library (`packages/core/src/residency/lifecycle.ts`, #517).
  Persistence landed in #662: the fenced residency store
  (`packages/remote/src/residency/store.ts`) writes per-model states to
  its `residency_states` table. Writing is opt-in through
  `transitionResidencyState`, and the profile-switch executor
  (`applyResidencyProfile`: router procedure, CLI verb, MCP tool) now writes
  `residency_states` for its victims and replacements. A same-group occupant
  that the plan observed occupying refuses the start with
  `ExclusiveGroupOccupied` before the engine runs. A same-group occupying row
  the plan did not observe is reconciled to downloaded only when it is `ready`
  and `directWorkloadProvenDown` proves its workload down (for example a
  crash-left keep-alive, or a ModelRun whose recorded pid is gone). Otherwise,
  including any `loading`/`warming` row, it is kept, logged as
  `[residency] lifecycle kept <model> <state> in group <group>: not proven down`,
  and the replacement start is refused with `ExclusiveGroupOccupied` before the
  engine runs, matching the direct-start rule. `applyOne`
  and `applyOneModelHost` (`packages/remote/src/workload/apply.ts`), which the
  reconciler calls, start a ModelRun's coordinator and a ModelHost through the
  node agent's `serverStart` and `modelHostStart` procedures, so the fenced
  direct-start lifecycle refusal covers those starts; the rpc-server workers
  `applyOne` starts for a ModelRun with `spec.workers` go through the agent's
  `rpcServerStart` procedure, which calls `startRpcServer` without
  `runDirectResidencyStart` and records no `residency_states` row, and the
  reconciler passes `applyOne` no gateway dispatcher, so it leaves a
  `spec.gateway` ModelRun `Pending` without starting it. What enforces today
  is the finite-budget admission math, the per-node residency-group start
  guard, the fenced direct-start lifecycle refusal and the read-only
  pre-launch gate, all four listed under Residency states and exclusion
  below. `llamactl residency status`, the
  `residencyStatus` procedure and the MCP tool now report the serving
  process's `residency_states` rows and any exclusive-group violation
  (`findExclusiveGroupViolations`, previously used only by the planner).
  Lifecycle-row boot recovery has landed, and direct ModelHost
  `modelHostStart`/`modelHostStop` now drive their `residency_states` rows
  through the same fenced walks (`direct-lifecycle.ts`), reconciling
  proven-down same-group peers and refusing an occupied exclusive group or
  an in-flight switch. The direct ModelRun `serverStart`/`serverStop` writers
  now do the same, recording the group from the agent-side ModelRun
  `llamactl.io/residency-group` label; when the stored ModelRun has no such
  label, or no ModelRun is stored under the name, `serverStart` takes the group
  from the catalog `residencyGroup` of the rel `resolveTarget` returns for its
  target (`directModelRunStartOpts`), and a label always wins; when neither the
  inline nor stored ModelHost has such a label, `modelHostStart` takes the group
  from the catalog `residencyGroup` of its first hosted rel, the inline rel
  winning over the stored rel (`directResidencyGroup`), and a label always wins;
  the switch's own `applyManifest` calls run in a switch scope and are walked
  only by the switch.
  Still pending: reconciliation outside a switch.
- The GLM-5.3-Flash Z13 eval record below covers the matched correctness-review
  trial for G-H1-T03. The remaining arms have no results in that trial.

## Catalog fields

Curated catalog rows carry optional candidate metadata in the `meta`
column of `curated-models.tsv`. The canonical top-level keys, per the
`CuratedMeta` zod schema in `packages/core/src/schemas.ts`:

| key              | meaning                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `availability`   | Declared availability: `available` (optional `reason`) or `unavailable` (non-empty `reason` required when declared unavailable). |
| `qualification`  | Stage (`experimental` \| `candidate` \| `validated` \| `production` \| `degraded`) plus optional `since` and `evidenceRef`.      |
| `runtime`        | Non-empty `engines` list plus optional `minBuild`, `toolCallFormat`, `reasoningFormat`, `chatTemplate`.                          |
| `contextMax`     | Positive integer maximum context length.                                                                                         |
| `params`         | Optional `totalB` and `activeB` (positive numbers) and `experts` (positive integer).                                             |
| `memory`         | Optional non-negative `residentGiB`, `diskBackedGiB`, `kvGiBPer32k`.                                                             |
| `residencyGroup` | Non-empty group name; members of one group hold exclusive memory on a node.                                                      |
| `license`        | Non-empty licence note.                                                                                                          |

See [tsv-schemas.md](tsv-schemas.md) for the column-9 wire format.

### The z13-large-gpu builtin rows

Nine builtin catalog rows declare `residencyGroup: z13-large-gpu`.
All nine are qualification stage `experimental`. Declared
availability and reason, copied verbatim from
`packages/core/src/catalog.ts`:

| id                                   | declared availability     | reason                                                                      |
| ------------------------------------ | ------------------------- | --------------------------------------------------------------------------- |
| `glm53-flash-a4e3s`                  | unavailable               | `artifact-not-downloaded`                                                   |
| `deepseek41-flash-1017-ud-iq1s`      | unavailable               | `artifact-not-downloaded; runtime-not-pinned`                               |
| `deepseek41-flash-1017-ud-iq1m`      | unavailable               | `artifact-not-downloaded; runtime-not-pinned`                               |
| `deepseek41-flash-1017-gsq-rco-iq1m` | unavailable               | `artifact-not-downloaded; runtime-not-pinned; exceeds-node-budget-resident` |
| `mimo26-flash-mopd-bpw25`            | unavailable               | `artifact-not-downloaded`                                                   |
| `mimo26-flash-mopd-a4x`              | unavailable               | `artifact-not-downloaded; runtime-unverified`                               |
| `mimo26-flash-mopd-bpw30`            | unavailable               | `exceeds-node-budget`                                                       |
| `glm53-flash-aj-iq2xxs`              | availability not declared | —                                                                           |
| `glm53-flash-ud-iq2xxs`              | availability not declared | —                                                                           |

Changing availability:

- A builtin row's availability lives in `catalog.ts` source, so
  changing it is a code PR.
- Custom rows come from `LOCAL_AI_CUSTOM_CATALOG_FILE` (default
  `curated-models.tsv` under the runtime dir). `listCatalog`
  concatenates them after the builtins; it does not merge them into
  builtin rows. `catalog list` shows a custom row with a builtin's id or
  rel as a second row, not a replacement, but the proxy and the routing
  stage read the last row per rel, and a catalog-id pin the last row
  carrying that id (see [What declared availability does at the
  proxy](#what-declared-availability-does-at-the-proxy)).

### Adding custom candidate rows

`llamactl catalog add <hf-repo> <gguf-file-or-relpath> [label] [family] [class] [scope] [--meta <json>]`
appends a custom row.

`--meta` takes a JSON object of the keys in the table above.

`addCurated` (`packages/core/src/catalogWriter.ts`) validates it against
`CuratedMeta` in strict mode (`.strict()`). An unknown key is refused with
`invalid catalog meta: unrecognized key(s): <keys>`, and nothing is written.

The CLI (`packages/cli/src/commands/catalog.ts`) refuses with exit 1 on
`catalog add: --meta is not valid JSON` and `catalog add: unknown flag <flag>`.
A missing value after `--meta` produces
`catalog add: --meta requires a JSON value`.

`--meta` always consumes the next token as its value, and that value is
never counted as a positional argument. A bare `--` ends flag
parsing, so a label starting with `--` goes after `--`.

The keys are written as compact JSON in column 9 (see [tsv-schemas.md](tsv-schemas.md)).

A row added with `qualification.stage` reports that stage as `catalogStage`
in `llamactl qualification status <rel>` (`packages/cli/src/commands/qualification.ts`).

`catalog add` cannot change an existing row: it refuses a rel already in any
catalog with `Catalog already contains <rel>`.

### What `catalog add` derives and refuses

`runAdd` (`packages/cli/src/commands/catalog.ts`) parses argv with
`parseAddArgs`. With fewer than two positional arguments it prints the
catalog usage on stdout, and the command exits 1. A `-h` or `--help` flag
prints that usage on stdout, and the command exits 0. `--meta=<json>` is
the inline form of `--meta <json>`, and an empty `--meta=` is refused with
`catalog add: --meta requires a JSON value`. `writeCuratedEntry` parses the
`--meta` JSON before `addCurated` runs.

`addCurated` (`packages/core/src/catalogWriter.ts`) derives every field the
caller left out.

- rel: a file argument containing `/` is used verbatim, so no repo-basename
  prefix is added. Any other file argument becomes `<repo-basename>/<file>`,
  where the repo basename is the part of the repo id after its last `/`.
- label: an omitted or empty label is the file basename without `.gguf`.
- family: the given value, otherwise `deriveFamily` reads the lower-cased
  repo id and the first match wins: `gemma-4` gives `gemma4`, `qwen3.6`
  gives `qwen36`, `qwen3.5` gives `qwen35`, `glm-5.3` gives `glm53`,
  `deepseek-v4.1` gives `deepseek41`, `mimo-v2.6` gives `mimo26`, and any
  other id containing `deepseek` gives `deepseek`. Anything else is
  `custom`.
- class: the given value, otherwise `resolveClass` reads the HF model info
  and calls `classifyRepo` (`packages/core/src/discovery.ts`). An explicit
  class skips that HF lookup. Only `multimodal`, `reasoning`, `general` and
  `custom` are accepted.
- scope: the given value, otherwise `candidate`. Any non-empty value is
  accepted.
- format: `gguf` when the rel basename ends in `.gguf` in any case,
  otherwise `mlx`.

A new quant-dir rel, one whose basename has no `.gguf`, is written with
format `mlx`. Adding `DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ2_M` writes
`mlx`, even though the builtin quant-dir row
`DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ1_M` carries `gguf`. Re-adding
that builtin rel is refused with `Catalog already contains <rel>`.

`deriveEntryId` builds the id as `<repo-basename>-<quant>`, lower-cased,
with every character outside `[a-z0-9._-]` replaced by `-`. The quant comes
from `quantFromRel` (`packages/core/src/quant.ts`), which matches only fixed
single-file suffixes. A shard-1 rel `...-00001-of-NNNNN.gguf` therefore
reads `custom`, and so does every `z13-large-gpu` candidate rel. The id is
then `<repo-basename>-custom`, so two quants of one repo collide: adding the
UD-IQ1_S and UD-IQ1_M shard-1 files of
`unsloth/DeepSeek-V4.1-Flash-1017-GGUF` gives both rows the id
`deepseek-v4.1-flash-1017-gguf-custom`. The duplicate guard is `findByRel`
(`packages/core/src/catalog.ts`), which compares the rel only, so the second
add is accepted. A catalog-id pin then resolves through the last row
carrying that id (see [What declared availability does at the
proxy](#what-declared-availability-does-at-the-proxy)). Pin custom candidate
rows by rel.

Refusals come in this order:

1. `addCurated` returns the `Usage: llamactl catalog add ...` line for an
   empty repo or file positional.
2. `Catalog already contains <rel>`.
3. With no class given, the HF lookup runs next. A duplicate rel never
   touches the network.
4. `invalid class '<class>'`.
5. `catalog field '<field>' contains illegal control character (\t/\n/\r)`,
   for a tab, newline or CR in any field.
6. `invalid catalog meta: unrecognized key(s): <keys>` or
   `invalid catalog meta: <path>: <message>`. Several issues are joined by
   `; `.
7. `invalid catalog meta: residencyGroup: group <group> is not declared (declared: z13-large-gpu)`.
   `RESIDENCY_GROUPS` (`packages/core/src/residency/lifecycle.ts`) declares
   only `z13-large-gpu`.

Each refusal prints on stderr as-is, with no `catalog add:` prefix, exits 1,
and writes nothing.

On success `writeCuratedEntry` appends one row to
`LOCAL_AI_CUSTOM_CATALOG_FILE`, creating its directory when needed. It
prints `Added curated entry to <file>`, `  id=<id>` and `  model=<rel>` on
stdout, and the command exits 0.

When the added rel's routing stage (`catalogQualificationStages`: the
catalog stage with qualification pin/applied overrides, #518) is
experimental or degraded, a fourth line `  qualification=<stage>`
follows. An experimental rel is served only on an exact model pin, and a
degraded one is served but ranked behind healthy routes. The line is a
signal only and never changes routing, the written row or the exit code.
A refused add prints nothing on stdout.

### Reading candidate rows with `catalog list` and `catalog status`

`llamactl catalog list [all|builtin|custom] [--json|--tsv]` (the USAGE in
`packages/cli/src/commands/catalog.ts`).

Scope defaults to `all` and format to tsv. `all` prints the builtin rows first,
then the custom rows (`listCatalog`, `packages/core/src/catalog.ts`).
The TSV output has no header line. An empty list prints nothing and exits 0.

Each row is the eight `curatedTsvFields` columns: `id`, `label`, `family`,
`class`, `scope`, `rel`, `repo`, `format`. `formatCatalogRow` adds a ninth,
tab-separated column of compact JSON holding only the meta keys the row sets,
in `curatedMetaFields` order. A row that sets none prints eight columns. Every
`z13-large-gpu` builtin row sets `residencyGroup` and `qualification`, so each
prints the ninth column. That column is where the TSV shows availability,
qualification stage and residency group. The column layout is in
[tsv-schemas.md](tsv-schemas.md).

`--json` prints a pretty JSON array of the entries. The meta keys are
top-level fields of each entry (`availability`, `qualification`, `residencyGroup`,
...), because `CuratedModel` extends the `CuratedMeta` shape
(`packages/core/src/schemas.ts`). With `--node <node>`, the rows come from that
node's `catalogList` procedure (`packages/remote/src/router.ts`), which adds an
`installed` boolean to each entry. A local `--json` entry has no `installed`
field. `--node all --json` prints the fan-out results instead of an entries
array: one element per node, `{ node, ok, data }` with that node's entries in
`data`, or `{ node, ok, error }` when the node failed (`runListFanOut`).
A local `--json` row carries `qualificationStage` only when its rel's routing
stage is `experimental` or `degraded` (`withListQualificationStage`), and a
`--node <node>` row is never annotated, because the stage map is node-local.

These exit 1: `Unknown flag for catalog list: <flag>`, `Unexpected extra
argument: <arg>`, `Unknown scope: <arg> (expected all | builtin | custom)`,
`catalog list: remote call to '<node>' failed: <message>` when the remote call
fails. With `--node all`, each TSV row is prefixed with the node name and a tab.
A failing node prints `[<node>] error: <error>` on stderr, and the command exits
2 when any node fails.

A custom row whose column 9 does not parse is skipped, with
`llamactl: skipping invalid catalog row in <file>:<line> rel=<rel> (<error>)`
on stderr. `<error>` is `invalid meta JSON`, `meta must be a JSON object` or
the schema's issue messages. The other rows still print and the command exits 0.
Rows with fewer than seven columns, blank lines and `#` comments are skipped
silently. Meta keys that are not in `curatedMetaFields` are dropped on load
(`parseMetaColumn`).

`llamactl catalog status <rel> [--json]` prints `rel=`, `installed=yes|no`,
`quant=` and `catalog=builtin|custom|none`. On a catalog hit it adds indented
`label=`, `family=`, `scope=` and `repo=` lines, then `class=`, `class_source=`
and `hf_enabled=`, plus `hf_repo=` and `hf_pipeline=` when known
(`printStatusReport`). `catalog=builtin` is reported whenever a builtin row has
the rel. It reports no candidate metadata: neither the text nor `--json`
(`StatusReport`) carries availability, the catalog `qualification` meta or
residency group. When the rel's routing stage (the catalog stage with
qualification `applied` and `pin` overrides, from
`catalogQualificationStages`) is `experimental` or `degraded`, the text ends
with a `qualification=<stage>` line and `--json` adds `qualificationStage`.
Any other stage leaves both outputs unchanged, and the flag never changes
routing or the exit code. Read those with `llamactl catalog list --json`, and
the effective stage with `llamactl qualification status <rel>`. A missing rel
prints `Usage: llamactl catalog status <rel> [--json]` and exits 1. `catalog
status` has no node dispatch: it always reads the local catalog and the local
`$LLAMA_CPP_MODELS`.

### Catalog subcommand help and argument handling

Part of #522. `runCatalog` in `packages/cli/src/commands/catalog.ts` dispatches
the five catalog subcommands — `list`, `status`, `add`, `promote` and
`promotions` — after `extractGlobalFlags` in `packages/cli/src/dispatcher.ts`
has taken `--node` and `--context` out of argv. The global flags are removed
wherever they sit before any `--`, so a subcommand never sees one placed
there; the scan stops at `--`, which passes through with everything after it.
That means only `catalog list` fans out for `--node all`; `status`, `add`,
`promote` and `promotions` do not treat `--node all` as a fan-out.

`llamactl catalog` with no subcommand, or with `help`, `-h` or `--help`,
prints the catalog usage on stdout and exits 0. Any other subcommand prints
`Unknown catalog subcommand: <subcommand>`, a blank line, then the usage, all
on stderr, and exits 1. There is no `unpromote` or `remove` subcommand, so
`catalog unpromote` and `catalog remove` are refused this way; see the rollback
section for removal and unpromotion operations.

`catalog list` has no help flag. `--help` is refused as
`Unknown flag for catalog list: --help`, while `-h` is read as a scope and
refused as `Unknown scope: -h (expected all | builtin | custom)`. Both errors
print on stderr and exit 1. The argv scan goes left to right and the first
error wins. When both `--json` and `--tsv` are given, the last one wins.

`catalog status` treats every argument starting with `--` as a flag, but reads
only `--json`. `--help`, `--tsv` and any other `--` flag are therefore silently
ignored. A single-dash argument is positional, so `catalog status -h` reads
`-h` as the rel and prints its report: `catalog=none`, the class from the path
pattern, and no HF lookup because the rel has no `/`. It then exits 0. A second
positional prints `Unexpected extra argument: <arg>` on stderr with no
`catalog status:` prefix and exits 1. With no rel — `catalog status --help`
included, since `--help` is only an ignored flag — it prints
`Usage: llamactl catalog status <rel> [--json]` on stderr and exits 1.

`catalog promotions` does have help: `-h` or `--help` anywhere in its arguments
prints the full catalog usage on stdout and exits 0. Every other argument is
ignored, `--json` included, so there is no JSON form; use the MCP
`llamactl.promotions.list` tool for JSON. A failed remote call prints
`promotions: remote call to '<node>' failed: <message>` on stderr and exits 1.
`<node>` is the `--node` value and reads empty (`''`) when the node comes from
the context's default node; the same holds for `catalog list:` and `promote:`
remote failures. Contrast this with `catalog promote`, whose usage goes to
stderr, as the rollback section says.

### What declared availability does at the proxy

Catalog metadata. The legacy proxy reads catalog `availability` in
`declaredUnavailableModels` (`packages/core/src/openaiProxy.ts`). Worker RPC
reports live deployment availability through a separate protocol field.
`catalog list` prints the catalog metadata through `formatCatalogRow`
(`packages/core/src/catalog.ts`).
`llamactl pull`, `llamactl apply`, `llamactl enable`, server start, keep-alive,
eval and bench all treat a declared-unavailable rel like any other row. Once a
route serves the rel, the proxy stops refusing it.

Ingress. When `LLAMACTL_UNIFIED_PROXY` is unset or `0` (the default), every
agent inference request goes through `proxyOpenAI`
(`packages/remote/src/proxy/create-proxy.ts`). That is the path described here.

The 503 refusal. A JSON-body request whose `model` matches no serving route is
checked against the declared-unavailable rows first. A match is an exact pin by
rel or by catalog id. The proxy then answers `503` with `error.code` and
`error.type` `model_unavailable`, `param: "model"`, `reason` set to the catalog
reason, and the message `model '<model>' is declared unavailable: <reason>`.
There is no `Retry-After`: the condition clears only when the catalog or the
artifact changes. This is the `model-unavailable` rejection in
`packages/core/src/routing/capabilities.ts` (#280 D-2). It comes before the
declared-not-loaded refusal, the `model_not_routed` 404 and the default-endpoint
fallthrough, so with no routes at all a pin of such a row is refused instead of
going to the default endpoint.

Exemptions. A model equal to `LLAMA_CPP_SERVER_ALIAS` or `LLAMA_CPP_DEFAULT_MODEL`
(`defaultTargetModelIds`) is exempt, and so is a catalog id whose rel is one of
those. A rel with a live route is also exempt, because a live route wins.

Override rules. The catalog is read builtin rows first, then custom rows, and the
last row for a rel wins. A later row that declares the rel `available`, or
carries no `availability`, clears an earlier unavailable declaration.
`catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`) applies the
same rule to the routing stage. A catalog-id pin resolves through the last row
carrying that id, so a custom row that reuses a builtin's id under another rel
redirects that id to the custom rel. `listCatalog` still lists every row.
`catalog add` refuses an existing rel with `Catalog already contains <rel>`
(`packages/core/src/catalogWriter.ts`), so such a row has to be hand-written in
the custom catalog file. The next request or `/v1/models` call sees the edit.

ModelHost served ids. A running ModelHost is routable under its first
`hostedModels` rel and that rel's basename. For `engine: llamacpp` — including
a Gufo fork launched through its llama-server shim — `spec.extraArgs` can
declare additional exact served ids with `--alias <id>`, `-a <id>` or the
repeatable `--served-model-name <id>`; both the separate-token and
`--flag=<id>` forms are recognized, and `_` in a long flag name reads as `-`
(`--served_model_name`), as llama.cpp folds it. A flag with an empty or
missing value, or one followed by another flag, declares no id. Those ids are
advertised in `/v1/models`, routed by the chat and embeddings endpoints,
counted in duplicate-id collision detection, and accepted as proof that an
already-running host is ours when it is adopted. They add aliases: they do not
replace the canonical rel or basename, and the upstream request keeps the
client's model string unchanged. Other engines do not serve these flags, so
for them the flags count for none of those purposes.

`/v1/models`. Plain `/v1/models` returns only `object` and `data`.
`/v1/models?include=declared` adds the `declared` and `unavailable` arrays
(`projectModelsResponseBody`). A repeated or comma-separated `include` works
(`handleOpenAIRoute`, `packages/remote/src/server/serve.ts`). Each `unavailable`
entry carries `id` (the rel), `object: "model"`, `created: 0`, `owned_by:
"llamactl-catalog"`, `catalogId`, `status: "unavailable"`, `reason` and
`routable: false`. Entries are sorted by rel, and a rel with a live route or a
default-target id is left out. For the stage on these entries, see
[Qualification and promotion](#qualification-and-promotion).

## Residency states and exclusion

The residency state model exists as a library (#517). Since #662 the
fenced residency store (`packages/remote/src/residency/store.ts`)
persists per-model states in its `residency_states` table:

- The file is `residency/operations.sqlite` under the llamactl home,
  or the path in `LLAMACTL_RESIDENCY_STORE`.
- Each `transitionResidencyState` write is fenced, compare-and-set on
  version, and checked against the lifecycle edges and exclusive-group
  occupancy over all persisted rows in one IMMEDIATE transaction.
- Writing is opt-in: only a caller that opens the store and calls
  `transitionResidencyState` writes rows. The profile-switch executor
  (`applyResidencyProfile`: router procedure, CLI verb, MCP tool) now writes
  `residency_states` for its victims and replacements. A same-group occupant
  that the plan observed occupying refuses the start with
  `ExclusiveGroupOccupied` before the engine runs. A same-group occupying row
  the plan did not observe is reconciled to downloaded only when it is `ready`
  and `directWorkloadProvenDown` proves its workload down (for example a
  crash-left keep-alive, or a ModelRun whose recorded pid is gone). Otherwise,
  including any `loading`/`warming` row, it is kept, logged as
  `[residency] lifecycle kept <model> <state> in group <group>: not proven down`,
  and the replacement start is refused with `ExclusiveGroupOccupied` before the
  engine runs, matching the direct-start rule.
  `llamactl residency status`, the `residencyStatus` procedure and the MCP
  tool now report the serving process's `residency_states` rows and any
  exclusive-group violation (`findExclusiveGroupViolations`, previously
  used only by the planner). Lifecycle-row boot recovery has landed, and
  direct ModelHost `modelHostStart`/`modelHostStop` now drive their
  `residency_states` rows (see Residency lifecycle states), as do the direct
  ModelRun `serverStart`/`serverStop` writers, recording the group from the
  agent-side ModelRun `llamactl.io/residency-group` label; when the stored
  ModelRun has no such label, or no ModelRun is stored under the name,
  `serverStart` takes the group from the catalog `residencyGroup` of the rel
  `resolveTarget` returns for its target (`directModelRunStartOpts`), and a
  label always wins; when neither the inline nor stored ModelHost has such a
  label, `modelHostStart` takes the group from the catalog `residencyGroup` of
  its first hosted rel, the inline rel winning over the stored rel
  (`directResidencyGroup`), and a label always wins; the switch's own
  `applyManifest` calls run in a switch
  scope and are walked only by the switch. Still pending: reconciliation outside
  a switch.
- Group declarations are not persisted. They come from the caller
  (default `RESIDENCY_GROUPS`). `catalog add` refuses a `--meta`
  `residencyGroup` that `RESIDENCY_GROUPS` does not declare, because an
  undeclared group would be ignored by every exclusive-group gate.

Since #276 opened, ModelHost starts are enforced (items 2 and 3 below),
boot recovery of interrupted profile-switch operations and lifecycle rows
has landed
([dynamic-residency.md](dynamic-residency.md#cancel-and-crash-recovery)),
and the residency store refuses a `desiredRevision` below its high-water
mark as `stale-revision` and, on `beginOperation`, refuses as
`reservation-exceeds-budget` a reservation that would push the pending and
committed reservations past a caller-supplied `nodeBudgetGiB`; the
profile-switch executor passes the plan's resolved node budget when it is
known. Still pending #276: reconciliation outside a switch, a mandatory
`desiredRevision` on `transitionResidencyState` (a write that carries none
is accepted and keeps the stored revision), and budget admission for
`transitionResidencyState`, which records no reservation and is not
budget-gated. The enforcement in place today is the following:

1. `packages/core/src/residency/admission.ts` — finite-budget
   admission arithmetic: refusals for an unknown budget, an
   unmeasurable allocation, or an over-budget commit; never treats an
   unknown budget as unlimited.
2. The per-node residency-group guard in `startModelHost`
   (`packages/remote/src/server/modelhost.ts`, #557 S5):
   - ModelHosts carrying the same `llamactl.io/residency-group` label
     value are mutually exclusive on a node.
   - `startModelHost` refuses a start while a same-group peer is
     Running, Starting (an in-flight start or a live/unverifiable
     starting record) or Unknown (an unverifiable pid).
   - The refusal runs before the manifest is persisted and before any
     reap or spawn, so a refused start leaves no desired state behind.
   - Error text:
     `residency-group <group> already has <state> ModelHost <host> on this node; stop it before starting <name>`.
     The result carries `residencyConflict` — `{ group, host, state }`.
   - Scope is the agent's own workloads store and runtime dir — that
     is the node. `spec.node` is not consulted.
   - Known limit: two separate agent processes (e.g. a CLI in-process
     apply and the daemon) starting different members at the same
     instant can both pass, because a peer's starting record is
     written only after prepareLaunch and spawn.
   - Only labelled ModelHost peers are checked. ModelRuns and
     unlabelled hosts are not.
3. The fenced direct-start lifecycle refusal (`runDirectResidencyStart`,
   `packages/remote/src/residency/direct-lifecycle.ts`, #517). The agent's
   `modelHostStart` and `serverStart` procedures
   (`packages/remote/src/router.ts`) run every direct start through it.
   A ModelHost takes its group from its `llamactl.io/residency-group`
   label, else the catalog group of its hosted rel (an inline manifest's
   rel winning over the stored manifest's); a ModelRun takes the label,
   else the catalog group of its resolved target. When another `loading` or `warming` row holds that
   exclusive group, or a `ready` row whose workload is not proven down, the
   start is refused before the engine runs, as
   `residency lifecycle refused <name> <from> -> <to>: ExclusiveGroupOccupied: <detail>`;
   a same-group `ready` peer proven down is instead reconciled to
   `downloaded` and logged as
   `[residency] lifecycle reconciled stale <peer> ready -> downloaded in group <group>`.
   It also refuses a start while a profile switch is in flight on the node, as
   `residency lifecycle refused <name>: profile switch in flight on this node; retry after it settles`.
   A writer inside the profile switch's own scope (its `applyManifest`
   calls) neither records nor refuses, and a node with no residency store
   file starts unrecorded. Details:
   [dynamic-residency.md](dynamic-residency.md#direct-modelhost-start-and-stop).
4. The pre-launch gate (`exclusiveGroupLaunchRefusal`,
   `packages/remote/src/residency/direct-lifecycle.ts`, #517). Launches read
   the local residency store before they spawn and refuse when any
   `loading`, `warming` or `ready` row holds the declared-exclusive residency
   group of what they launch. Sandbox launches count a row for the same id
   and hold a `loading` row in an existing journal until process exit:
   `llamactl eval run <model>` without `--url`,
   `llamactl eval perf --launch` and `llamactl admit measure` exit 1; the
   eval matrix runner spawns no refused engine, and writes an error cell for
   every workload of a refused model and for the one workload whose judge is
   refused; `llamactl bench preset` and `bench vision` exit 1, and the
   agent's bench subscriptions return the refusal as a stream error; the
   post-pull auto-tune records the preset or vision step as skipped with
   kind `exclusive-group-occupied`, and `llamactl candidate test` reports
   the step not run with the refusal as its reason.
   `llamactl keep-alive start` exits 1, locally or through the agent's
   `keepAliveStart` procedure, and the keep-alive worker's pre-start gate
   records `start-refused`; these keep-alive gates pass `ignoreModel` so
   only the target's own row is ignored, because the worker records that row
   itself through `runDirectResidencyStart` and
   `runDirectResidencyStop` (`keepAliveRecordedStart`,
   `keepAliveRecordedStop`). The refusal reads
   `residency lifecycle refused <id> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`.
   It also refuses while a profile switch is in flight
   (`residency lifecycle refused <id>: profile switch in flight on this node; retry after it settles`)
   or when the store cannot be read
   (`residency lifecycle refused <id>: store unavailable (<error>)`). The
   gate is unfenced and never reconciles a proven-down peer, and a node with
   no store file launches as before.

Observable signals operators use today:

- catalog `availability.declared`;
- manifest `spec.enabled`;
- `llamactl get workloads` phases: Running / Stopped / Mismatch /
  Unreachable / Foreign, and unknown for a ModelHost whose node cannot
  confirm the recorded pid;
- the guard's Running / Starting / Unknown peer states;
- template readiness probes (e.g. `/ready` flipping to 200).

### Arguments, output and refusals of enable and disable

Part of #522. Both verbs are
`llamactl enable <workload> [--managed --node <owner>]` and
`llamactl disable <workload> [--managed --node <owner>]`
(`packages/cli/src/commands/enable.ts`,
`packages/cli/src/commands/disable.ts`). They share one implementation
(`packages/cli/src/commands/setEnabled.ts`), and they are the runbook's
levers in steps 3, 6 and 9.

With no arguments the command prints its usage on stdout and exits 1;
when the first argument is `-h` or `--help` it prints the same usage on
stdout and exits 0. Only the first argument is checked for help and
taken as the workload name, so `llamactl enable <name> --help` enables
`<name>`; every later argument is ignored except `--managed`, which
counts wherever it appears.

The global `--node`/`-n`, `--context` and `--cluster-config` flags are
removed before dispatch (`extractGlobalFlags`,
`packages/cli/src/dispatcher.ts`), so they may come before or after the
verb. Without `--managed`, `--node` does not choose where the toggle
runs: the manifest's `spec.node` does.

When the runtime dir (`LOCAL_AI_RUNTIME_DIR`) holds the
`managed-residency-v1` marker (`hasManagedRuntimeMarker`,
`packages/core/src/residency/managed-runtime.ts`; an lstat error other
than ENOENT also counts as present), both verbs refuse before reading
any manifest. They print
`use --managed --node <owner> to change this managed workload` on stderr
and exit 1. The line has no verb prefix.

Otherwise the stored ModelRun named `<workload>` is tried first, then
the ModelHost of that name. When neither loads, including a manifest
that fails to parse, the command prints
`enable: workload not found: <workload>` or
`disable: workload not found: <workload>` on stderr and exits 1.

`disable` stores the manifest with `spec.enabled: false` before the
apply, so a refused stop leaves it stored disabled while the engine
keeps serving. `enable` stores `spec.enabled: true` only after the apply
succeeds, so a refused start leaves the stored manifest unchanged.

Success prints `enabled <kind>/<workload>` or
`disabled <kind>/<workload>` on stdout, where `<kind>` is `modelrun` or
`modelhost`, and exits 0. A failed apply prints `<verb>: <error>` on
stderr and exits 1. When the failure is an admission refusal, a second
line `<verb>: admission refused: <reason>` follows, where `<reason>` is
`BudgetExceeded`, `BudgetUnknown` or `ReservationInvalid`
(`AdmissionRefusalReason`, `packages/remote/src/workload/apply.ts`).

When `enable` of a ModelRun fails because the NodeRun residency policy
refused an eviction victim, a second line
`enable: residency policy refused: <reason>` follows instead, where
`<reason>` is `EvictMinResidency`, `EvictMinResidencyUnknown`,
`EvictCooldown` or `EvictCooldownUnknown`. It is read from the first
`False` condition carrying one of those reasons, and other eviction
refusals print no such line. A ModelHost enable prints only the error
line, because its failure outcome carries no such reason.
(Part of #519)

`enable` of a ModelRun that is not a `spec.gateway` manifest, or of a
ModelHost, can print `enable: warning:` lines on stderr before the
result line, even before a refusal: one for each mis-scoped NodeRun
named by or matching the manifest's `spec.node`. It also prints one
with the `nodeRunInertKnobWarnings` text, after those, when the NodeRun
whose `metadata.name` equals `spec.node` sets
`spec.budget.memoryGiB` next to `spec.residency.safetyMarginRatio`. When
neither applies it prints none. `disable` never prints `enable: warning:`
lines.
See
[dynamic-residency.md](dynamic-residency.md#noderun-residency-policy-knobs).

`--managed` sends the toggle to the owner's authenticated
`managedWorkloadSetEnabled` procedure (`packages/remote/src/router.ts`).
It needs a global `--node <owner>`. With none, or with `local` or `all`,
it prints `enable: --managed requires --node <owner>` (or the `disable:`
form) and exits 1. The current context's default node does not count.

Managed success prints `<action> <workload> on <owner>` on stdout, where
`<action>` is what the owner reports and `<workload>` is the workload
name as the owner reports it. Any failure, for example
`ManagedOwnerRequired` from an agent that is not a managed owner, prints
`<verb>: <message>` on stderr and exits 1. The managed path prints no
`enable: warning:` line and no admission line. See
[dynamic-residency.md](dynamic-residency.md#stage-1---manual-switch).

### Recording a measured memory envelope

`llamactl admit calibrate <local-evidence.json>` imports attributed samples
collected on the local host into `measured-calibrations.sqlite` under the
llamactl state directory (`DEV_STORAGE` or `~/.llamactl`). The report has
three fields.

- Use the owner-provided `key` below for managed launches. A structured
  `key` contains `artifactRevision`, `engine`, `engineBuild`, `ctx`,
  `kvType`, `speculative`, `prefillBatch`, and `concurrency`. Set
  `speculative.mode` to `none`, `mtp`, or `draft`, with the draft
  `artifactRevision` for `draft`.
- `samples` contains `status`, `source`, `observedAtMs`, `processBytes`,
  `processDeviceBytes`, and `sharedDeviceBytes` for each observation. Use
  epoch milliseconds for sample time and use `null` for unavailable readings.
  Optional `deviceAccounting` describes the measured coverage. Use `disjoint`
  when `processBytes` excludes the attributed device allocation. The importer
  adds the two readings in this mode and uses it when the field is omitted.
  Use `included` for a process total that already covers its device
  allocation. A separate device reading can accompany the total for audit.
  Use `unknown` when coverage or overlap is unverified. The importer refuses
  such a sample. Shared-device readings never contribute to the model's
  measured allocation.
- `options` contains `minSamples` and `overheadFraction`.

For managed admission, obtain the key from the worker that owns the
workload. The command returns the key, declared charge, charge for the next
managed launch, and whether fresh evidence matched.

```sh
llamactl --node <owner> admit calibration-key <workload>
```

MCP clients can call `llamactl.residency.calibration-key` with `node` and `workload`.

Use the returned `key` object in the report and import it locally on that
same worker. Measure a launch of the inputs described by the key and
check the key again afterward. A changed key requires a fresh measurement. The key fingerprints the
owner's ID, assembled engine arguments and environment plus observed local
generations of the executable, weights, and supported auxiliary inputs.
This includes the configured context, KV types, prefill, concurrency,
and recognized draft, MTP and adapter paths. Select the native engine
executable directly. Keep the qualified build and its runtime libraries
immutable during a calibration.

The managed key currently covers local llama.cpp ModelRun and ModelHost
launches and Kapitsa ModelHosts with supported arguments. Unsupported
flags, dependency layouts, or engine settings leave the key unavailable.
The owner rechecks matching evidence during apply, profile preflight and
launch. Fresh evidence can raise the declared charge. An invalid or
expired report leaves the declared charge in effect. An unreadable store
refuses admission for a launch with a supported key. The physical
capacity gate and host reserve apply to either charge.

The structured key format remains available for reports consumed by
operators and callers supplying their own verified key resolver. The
`admit measure` RSS cache remains separate.

### Arguments, output and refusals of admit calibrate and calibration-key

Part of #522. `llamactl admit` with no arguments prints its usage on stdout and exits 2; `-h` or `--help` prints it and exits 0. The usage lists `admit calibrate` and `admit calibration-key` (`packages/cli/src/commands/admit.ts`).

`llamactl admit calibrate <local-evidence.json>` takes exactly one argument. When that argument is `-h` or `--help` it prints its usage on stdout and exits 0; no argument, or more than one, prints the same usage on stderr and exits 2. An unreadable file or invalid JSON prints `admit calibrate: unable to read evidence (<error>)` and exits 2. A report that fails the schema prints `admit calibrate: invalid evidence (<details>)` and exits 2. The schema is strict at every level, so an unknown field in the report, `key`, `samples`, a sample or `options` is refused. The key is either the structured key or `{ managedLaunchDigest }` with 64 lowercase hex characters (`packages/cli/src/commands/admit-calibrate.ts`).

A refusal prints `admit calibrate: <reason>` and exits 1 (`packages/core/src/resources/memory.ts`, `packages/fleet-supervisor/src/measured-memory.ts`). The four reasons:

`invalid-key`: a blank (after trimming) `artifactRevision`, `engine`, `engineBuild` or `kvType`; a `draft` speculative mode with a blank `artifactRevision`; a non-positive or non-integer `ctx`, `prefillBatch` or `concurrency`; or a malformed digest.

`invalid-input`: any of these. `minSamples` is not a safe integer of at least 1, or `overheadFraction` is not finite and >= 0. Any `ok` sample with a non-blank `source` has a negative or non-finite `processBytes`, `processDeviceBytes`, `sharedDeviceBytes` or `observedAtMs`; this check covers every such sample, including one that would otherwise be skipped for null `processBytes`. An explicit `disjoint` or `included` sample has null `processBytes`. An `included` sample's device bytes exceed `processBytes`. A disjoint sample's `processBytes` plus `processDeviceBytes` is not finite. The envelope (peak plus overhead) is not finite. A usable `ok` sample lacks an epoch-ms `observedAtMs` or carries a future one.

`unknown-device`: a usable sample declares `unknown` accounting, or a disjoint sample (including a sample that omits `deviceAccounting`) has null `processDeviceBytes`.

`insufficient-samples`: fewer usable samples than `minSamples`.

Some samples are skipped rather than refused: those whose `status` is not `ok` or whose `source` is blank, and those with null `processBytes` and no `deviceAccounting`. A store write failure prints `admit calibrate: unable to record evidence (<error>)` and exits 1.

On success it prints `Recorded <bytes> bytes in <path>`. Bytes is the envelope: the peak plus ceil(peak × overheadFraction). It prints `Kept existing calibration in <path>` (exit 0, nothing changed) when the stored row for the same key has a later measurement time (the latest usable sample's `observedAtMs`), or the same time with an equal or larger envelope. `--node` does not redirect `admit calibrate`: it always writes `measured-calibrations.sqlite` on the host that runs the command.

`llamactl --node <owner> admit calibration-key <workload>` needs exactly one workload and an explicit `--node` other than `all`; the current context's default node does not count. Otherwise it prints `Usage: llamactl --node <owner> admit calibration-key <workload>` on stderr and exits 2. On success it prints the owner's result as one line of JSON on stdout and exits 0. Any failure prints `admit calibration-key: <message>` and exits 1, including the deadline `node '<node>' did not answer within <ms> ms`.

### Arguments, output and refusals of the admit check

Part of #522. `llamactl admit <workload-name-or-yaml-path> [flags]` is a local dry run: it starts nothing and writes nothing. It reads one manifest and probes the memory of the machine that runs the command, then projects whether the workload would still fit after loading. A target ending in `.yaml` is read as a path; any other target reads `templates/workloads/<target>.yaml` relative to the current directory. Unlike `admit measure`, the target is not validated against a name pattern; whatever follows the rules above is passed to the file reader. The workload name reported in every output line is `metadata.name` when the manifest declares one, and the target argument otherwise. A YAML document whose top level is not a mapping (a list or a scalar) is treated as an empty manifest, so it reaches the memory refusal below.

The flags are `--headroom-mb=<n>` (default 1024), `--safety-factor=<f>` (default 1.3, alias `--overhead-factor=<f>`), `--compressor-max-mb=<n>` (off by default), `--json` and `--quiet`. Only the `=` forms are read; any other argument, including `--headroom-mb 512` with a space or an unknown flag, is silently ignored. Flags are applied left to right: the first bad value stops the parse, and a later repeat of a good flag overwrites an earlier one. A value that is not a finite non-negative number prints `admit: <flag> must be a finite non-negative number (got <value>)` on stderr and exits 2 before the manifest is read. An empty value such as `--headroom-mb=` reads as 0 and is accepted. JavaScript coerces the empty string to 0 when parsing the flag value (`packages/cli/src/commands/admit.ts`).

Refusals come in two shapes. An unreadable file or invalid YAML prints `admit: failed to read <path>: <message>` and exits 2. A manifest that declares neither prints `admit: <name>: spec.resources must declare expectedMemoryGiB or residentGiB — cannot project headroom` and exits 2. This applies even when a measured peak is cached for the model, because the declared charge is resolved first. The declared charge is `declaredModelHostMemoryGiB` in `packages/remote/src/workload/admission.ts`. When both are declared the larger is charged. A streamed ModelHost can therefore carry `residentGiB` alone and a ModelRun its `expectedMemoryGiB` alone.

Before projecting, the check looks up a prior measurement. The cache key is `<spec.target.value>::` for a ModelRun and `<spec.hostedModels[0].rel>::` for a ModelHost; any other kind has no lookup. These are exactly the keys `admit measure` writes, so measuring a workload once makes every later `admit` check use the measured peak. The cache file is `LLAMACTL_MEASURED_MEMORY_PATH` when set, otherwise `$HOME/.llamactl/measured-memory.json` (`packages/fleet-supervisor/src/measured-memory.ts`). A missing or unreadable file, invalid JSON, a missing key, or an `rssPeakMb` that is non-finite or negative falls back to the declared charge without complaint. With a measured peak the projection is free − peak × 1.05 / 1024 GiB, ignoring the safety factor entirely; without one it is free − declared GiB × safety factor (`projectAdmissionHeadroom` in `packages/fleet-supervisor/src/policy.ts`).

Free memory comes from `probeNodeMem` in `packages/fleet-supervisor/src/node-probe.ts`. On macOS it is the `vm_stat` "Pages free" count times the page size. On Linux it is MemAvailable from `/proc/meminfo`, and compressor is used swap (SwapTotal − SwapFree), so `--compressor-max-mb` compares against used swap there rather than a macOS-style compressor pool. On any other platform free is 0, which denies nearly everything. The check does not consult the snapshot's `available` flag, so a reading with no data runs with 0 MiB free instead of refusing.

The decision runs in `projectAdmissionHeadroom` (`packages/fleet-supervisor/src/policy.ts`). The headroom gate reports `projected_free_below_headroom` when projected free is below the headroom minimum. The headroom check runs first. A workload that fails both gates therefore reports only the headroom reason. Then, only when `--compressor-max-mb` is set, a compressor at or above the ceiling reports `compressor_above_threshold`. Exit 0 means ALLOW and exit 1 means DENY. Exit 2 is reserved for usage errors, unreadable manifests and the memory refusal.

Output has three forms. `--json` wins over `--quiet`. When both are given, the JSON form prints. The JSON object carries `workload`, `currentFreeMb`, `currentFreeGiB`, `currentCompressorMb`, `compressorMaxMb` (null when unset), `expectedMemoryGiB`, `safetyFactor`, `measuredPeakMb` (null when no measurement matched), `headroomMinMb`, `projectedFreeGiB`, `allowed`, `reason` (null when allowed) and `source`. The quiet form is one line: `allow <name>` on success, and `deny <name> — <reason> (projected_free=<x>GiB, min=<y>GiB)` on denial. The narrative form prints a `workload:` line, a `current free:` line, a `compressor:` line only when `--compressor-max-mb` was passed, then either the measured-peak line ending `[source: measured]` or the expected-to-load line ending `[source: declared]`, followed by `projected free:`, `headroom min:`, `decision: ALLOW` or `decision: DENY`, and a `reason:` line on denial (`packages/cli/src/commands/admit.ts`).

`--node` is ignored: `extractGlobalFlags` strips it in `packages/cli/src/dispatcher.ts` before `runAdmit` sees argv, and the check reads the local manifest and local memory regardless. To let the check use real measurements, run `admit measure` first; it fills the RSS cache described in [Recording a measured memory envelope](dynamic-fleet-models.md#recording-a-measured-memory-envelope).

### Arguments, output and refusals of admit measure

Part of #522. `llamactl admit measure <workload-name-or-yaml-path> [flags]` (`packages/cli/src/commands/admit-measure.ts`, dispatched from `runAdmit` in `packages/cli/src/commands/admit.ts`) launches the workload's engine on a sandbox port bound to 127.0.0.1, samples its RSS, stops it, and writes the result to the measured-memory cache that the admit check reads. The `llamactl admit` usage does not list `admit measure`. It has its own usage.

With no arguments it prints its usage on stdout and exits 2; when the first argument is `-h` or `--help` it prints the same usage and exits 0. Only the first argument is checked for help. The flags are `--port=<n>`, `--steady-state-seconds=<n>` (default 30) and `--samples=<n>` (default 6). Only the `=` forms are read; any other argument, including `--port 18000` with a space or an unknown flag, is silently ignored. A later repeat overwrites an earlier one. Values are read with parseInt, so `--port=18000abc` reads 18000.

Refusals run in this order. A `--port` value that is not an integer from 1 to 65535, including an empty `--port=` (got: NaN), prints `admit measure: invalid --port value (must be a positive integer 1–65535, got: <value>)` on stderr and exits 2. `--steady-state-seconds` and `--samples` are not validated. A `--samples` value of 0, a negative value or one that is not a number collects no sample, so the run launches the engine and then fails with the no-samples line below.

A target that does not end in `.yaml` must match `^[a-zA-Z0-9][a-zA-Z0-9._-]*$` and contain no `..`. Otherwise it prints `admit measure: invalid workload name: <target>` on stderr and exits 2. A `.yaml` target is always accepted. The manifest path follows the same rule as the admit check: a `.yaml` target is a path, anything else reads `templates/workloads/<target>.yaml`. An unreadable file prints `admit measure: cannot read <path>: <message>` on stderr and exits 2. Invalid YAML, or an empty document, is not caught. The parse or property error escapes the command instead of printing an `admit measure:` line. This differs from the admit check.

A ModelRun whose `spec.extraArgs` carries a model-source flag prints a message beginning `admit measure: ModelRun spec.extraArgs cannot carry <flag>;` and exits 2. The flags are `-m`, `--model`, `-mu`, `--model-url`, `-hf`, `-hfr`, `--hf-repo`, `-dr` and `--docker-repo`. A `--` flag also matches in its `=<value>` form and with underscores in place of hyphens. The check runs after the port and host flags are stripped. The rest of the message names `spec.target`, the #517 group gate and the measured-memory key. ModelHost `extraArgs` are not checked.

A kind other than ModelRun or ModelHost prints `admit measure: unsupported manifest kind '<kind>'`, with `'none'` when the kind is missing. A ModelHost whose `spec.engine` is not `omlx` prints `admit measure: unsupported ModelHost engine '<engine>'`. An oMLX ModelHost without `spec.binary` prints `admit measure: ModelHost spec.binary is required`. The model-source, kind, engine and binary refusals all print on stderr and exit 2.

For a ModelRun, the sandbox command is `spec.binary` (default `llama-server`) with `--model <LLAMA_CPP_MODELS>/<spec.target.value>`. When `LLAMA_CPP_MODELS` is unset it uses the bare rel. Then come `spec.extraArgs` with `--port`, `-p` and `--host` and their values removed (and the `--port=`/`--host=` forms removed), then `--port <port> --host 127.0.0.1`. The health path is `/health`. For an oMLX ModelHost, the command is `<spec.binary> serve <spec.hostedModels[0].rel>` plus the stripped extraArgs and the same port and loopback-host suffix. The health path is `/v1/models`. The health timeout is `spec.timeoutSeconds` (default 60), polled once a second. The cache key is `<spec.target.value>::` for a ModelRun and `<spec.hostedModels[0].rel>::` for a ModelHost. These are the same keys the admit check reads. The workload name is `metadata.name`, falling back to the target.

Before every attempt it runs the read-only exclusive-group gate (`exclusiveGroupLaunchRefusal`, `packages/remote/src/residency/direct-lifecycle.ts`) against the local residency store. A refusal prints `admit measure: <refusal>` and exits 1. See [Residency states and exclusion](#residency-states-and-exclusion) for the wording. Without `--port` it scans upward for a free 127.0.0.1 port from a random start between 18000 and 18499 (18000 plus `Math.floor(Math.random() * 500)`), trying the start port through start+1000 inclusive, which is 1001 ports, and makes up to 3 attempts. With `--port` it makes one attempt on that port without checking that the port is free.

On success stdout is `launching: <binary> ... --port <port>`, then `waiting for health at <url> (pid <pid>, timeout <s>s)...`, `sampling RSS over <s>s (<n> samples)...` and `terminating sandbox...`, then a blank line, `measured: <name>`, and indented `model key:`, `peak RSS:` / `mean RSS:` (MiB, one decimal), `samples:` and `cached:` lines. It exits 0. RSS comes from `ps -o rss= -p <pid>`. The first sample is taken immediately, then one every max(1000, round(seconds×1000/samples)) ms. When `--steady-state-seconds` is not a number, that interval is NaN and the samples are taken back to back. Sampling stops early if the process exits, and a reading that is not positive is skipped.

The `cached:` line shows the value of `LLAMACTL_MEASURED_MEMORY_PATH` when set and the literal `~/.llamactl/measured-memory.json` otherwise. When the variable is unset, the file actually written is `$HOME/.llamactl/measured-memory.json`, or `/tmp/.llamactl/measured-memory.json` when `HOME` is also unset (`measuredMemoryCachePath` in `packages/fleet-supervisor/src/measured-memory.ts`); when it is set, the cache writer uses that override.

Launch failures exit 1. A health timeout prints `admit measure: Health check timed out after <ms>ms: <url>`. It is followed by `admit measure: process exited before health check passed` when the process had exited; that case is retried while attempts remain and no `--port` was given. Otherwise it is followed by `admit measure: health check failed`, which is not retried. Either line is followed by `  launch stderr (tail):` and the last 8 non-empty stderr lines when there are any. A failed free-port scan prints `admit measure: No free port found in range <a>–<b>` and is retried while attempts remain. The other fatal launch messages are `admit measure: failed to spawn process (no PID)` and `admit measure: no RSS samples collected (process may have exited too early)`. If SIGTERM does not stop the engine within 10 s, it sends SIGKILL and warns `admit measure: process did not exit cleanly (SIGKILL sent)`.

`writeMeasuredMemoryCache` (`packages/fleet-supervisor/src/measured-memory.ts`) merges the entry under its key, replacing an earlier entry for that key and keeping the others. A missing or invalid file starts a fresh map. The entry carries `workloadName`, `measuredAt`, `rssMeanMb`, `rssPeakMb`, `sampleCount`, `engineKind` (`llama.cpp` or `oMLX`) and `binary`. The admit check uses only `rssPeakMb`.

`--node` is ignored: `extractGlobalFlags` strips it in `packages/cli/src/dispatcher.ts`, and the measurement always runs on the local host.

### Residency lifecycle states

`packages/core/src/residency/lifecycle.ts` is pure and synchronous:
states in, decisions out. `planProfileSwitch`
(`packages/core/src/residency/planner.ts`) is called by
`packages/remote/src/residency/procedures.ts` behind `llamactl residency
plan` and `apply-profile`. Since #726, `applyResidencyProfile` passes
`operation.lifecycle`, so `profile-transition.ts` wraps the executor deps
in `withResidencyLifecycle`
(`packages/remote/src/residency/lifecycle-steps.ts`). A profile-switch
replacement takes its group from the manifest's `llamactl.io/residency-group`
label; when there is no label, it takes the catalog `residencyGroup` of the
ModelRun's resolved target rel or the ModelHost's hosted rel
(`residencyGroupOf` in apply-profile.ts), and the label always wins. Each hop
is a
`RESIDENCY_TRANSITIONS` edge: a victim walks `ready` → `draining` →
`unloading` → `downloaded`|`failed`; a replacement walks → `loading` →
`warming` → `ready`|`failed`; an observed same-group occupant refuses
with `ExclusiveGroupOccupied` before the engine runs. Since #741 (Part
of #517) the
direct ModelHost writers `modelHostStart`/`modelHostStop` route through
`packages/remote/src/residency/direct-lifecycle.ts`: they claim the shared
apply-profile fence, walk the row the same way, reconcile proven-down
same-group peers, and refuse a start while a profile switch is in flight.
The direct ModelRun writers `serverStart`/`serverStop` route through the same
wrapper, recording the group from the agent-side ModelRun
`llamactl.io/residency-group` label; when the stored ModelRun has no such label,
or no ModelRun is stored under the name, `serverStart` takes the group from the
catalog `residencyGroup` of the rel `resolveTarget` returns for its target
(`directModelRunStartOpts`), and a label always wins; when neither the inline
nor stored ModelHost has such a label, `modelHostStart` takes the group from the
catalog `residencyGroup` of its first hosted rel, the inline rel winning over
the stored rel (`directResidencyGroup`), and a label always wins. Operator
force-unload
(`residencyForceUnload`) routes its stop through the same wrapper after the
lease drain commits. Since #847 (Part of #517) the detached keep-alive worker
records its own row through the same wrapper: `keepAliveRecordedStart` and
`keepAliveRecordedStop` (`packages/cli/src/commands/keepAlive.ts`) wrap the
worker's engine start in `runDirectResidencyStart` and its worker-exit stop in
`runDirectResidencyStop`. The row is keyed by the keep-alive target as given,
not the resolved rel, and the start takes its group from the catalog
`residencyGroup` of the rel being started, so a failed start leaves the row
`failed` with that group and only a confirmed stop walks it to `downloaded`. A
keep-alive target has no ModelRun or ModelHost manifest, so
`directWorkloadProvenDown` (`packages/remote/src/router.ts`) proves it down
through `keepAliveWorkloadProvenDown` (see [dynamic-residency.md](dynamic-residency.md#direct-modelhost-start-and-stop)).
Bookkeeping never blocks a stop: a stop
whose claim or walk fails still runs and logs `not recorded`. A direct stop
runs before its row moves and walks it to `downloaded` only once the stop is
confirmed; an unconfirmed stop (the process may still be alive) leaves the row
occupying, so its exclusive group is not freed, and logs `not recorded:
unconfirmed stop (process may be alive)`. The profile
switch's own `applyManifest` calls run in a switch scope
(`runInResidencySwitchScope`) and are walked only by the switch. Still
pending: reconciliation outside these paths, and #276.
`llamactl residency status` reports these rows and any exclusive-group
violation (#731), and a wet switch refuses to unload a session-bound victim
with `SessionsActive` (#730; see [dynamic-residency.md](dynamic-residency.md)).

| state         | legal next states                | occupying |
| ------------- | -------------------------------- | --------- |
| `unavailable` | `downloaded`                     | no        |
| `downloaded`  | `loading`, `unavailable`         | no        |
| `loading`     | `warming`, `failed`, `unloading` | yes       |
| `warming`     | `ready`, `failed`, `unloading`   | yes       |
| `ready`       | `draining`, `failed`             | yes       |
| `draining`    | `unloading`, `failed`            | no        |
| `unloading`   | `downloaded`, `failed`           | no        |
| `failed`      | `downloaded`, `unavailable`      | no        |

The occupying states (`loading`, `warming`, `ready`) hold a group's
memory.

`RESIDENCY_GROUPS` declares `z13-large-gpu` as exclusive. Membership
comes from the catalog `residencyGroup` field and the
`llamactl.io/residency-group` label.

`evaluateResidencyTransition` checks, in order:

- The member must be present, else `UnknownMember`.
- The transition must be legal per the table, else `IllegalTransition`.
- Only when the target state is occupying and the member has a group,
  the group must be declared, else `UnknownGroup`. If that group is
  exclusive, no other member may be occupying it, else
  `ExclusiveGroupOccupied`, which carries the lowest-sorted occupying
  `peer`.
- Refusals return `{ ok: false, reason, detail }`.

`findExclusiveGroupViolations` reports every exclusive group with two or
more occupying members.

Lifecycle-row boot recovery (Part of #517) sweeps interrupted transient
states (`loading`, `warming`, `draining`, `unloading`) to `failed` under
the same claimed fence as the profile-switch operation recovery, releasing
exclusive-group capacity. On a claimed pass for a stale legacy pending switch,
it sweeps every interrupted row. A nonterminal `committed` switch retains its
reservation and lifecycle rows across agent restarts because its replacement
process may still be live. Boot reports a `dispatchUnverified` count for these
operations. When the store holds no
nonterminal operation row, it also sweeps lifecycle rows interrupted outside a
switch, such as a direct start whose agent died in `loading`, once they have
made no progress for 30 minutes and their workload is proven down, under its
own claim of the apply-profile fence. A workload that is not proven down, for
example an engine that outlived its agent, keeps its row. The outside-a-switch
pass also moves a stale `ready` row to `failed` over the legal `ready` ->
`failed` edge once it has made no progress for 30 minutes and its workload is
proven down, for example an engine that crashed, or a host that rebooted, while
its row read `ready`; the claimed pass never touches `ready` rows
(`ORPHAN_LIFECYCLE_STATES` in `packages/remote/src/residency/boot-recovery.ts`
is `INTERRUPTED_LIFECYCLE_STATES` plus `ready`). The agent passes
`directWorkloadProvenDown` as the proven-down predicate, and without one the
pass fails closed and never opens the store. A `ready` row younger than the
window, or one beside any nonterminal operation row, stays `ready` until a
later boot. The group is not wedged forever: before the window elapses an
operator stop or
`llamactl residency force-unload` also clears it. Any nonterminal operation row keeps
this sweep off. When no profile-switch row is nonterminal, boot recovery first
finishes `evict:` rows that have made no progress for 30 minutes as `unknown`,
so a crashed eviction no longer disables the outside-a-switch sweep; a younger
or malformed `evict:` row still keeps it off, and until then an operator stop or
`llamactl residency force-unload` clears a stuck interrupted row, and an
`evict:` row does not block either. It is implemented in
`runProfileSwitchBootRecovery` (`packages/remote/src/residency/boot-recovery.ts`)
with `failInterruptedLifecycleRows`. Per-row write failures and refusals
are contained and counted without stopping the sweep; a failed row
listing counts as one record failure. When the sweep moved at least one
row or recorded at least one failure, the agent logs one counts-only line:
`[residency] lifecycle boot recovery {"failed":N,"recordFailures":M}`. A
claimed pass logs it after the profile-switch line; the outside-a-switch pass
logs only this lifecycle line, with no profile-switch line. Its
`recordFailures` counts lifecycle rows only; the profile-switch line's
`recordFailures` counts operation rows only.

### Arguments, output and refusals of keep-alive start and stop

Part of #522. The operator forms are `llamactl keep-alive start <target> [--json]`
and `llamactl keep-alive stop [--name <workload>] [--grace=<s>] [--json]`; the
argument parsing and dispatch described here live in
`packages/cli/src/commands/keepAlive.ts`. Bare `llamactl keep-alive` prints the
usage on stdout and exits 1. `help`, `-h` and `--help` print it on stdout and exit 0. Any
unrecognized subcommand prints `Unknown keep-alive subcommand: <subcommand>`, a blank
line and the usage on stderr, and exits 1. `worker` is only the internal entry
point that `start` spawns. `status` is documented elsewhere (#1463).

Start arguments (`parseJsonPositionalArgs`) are scanned left to right. `--json` selects JSON output.
`-h`/`--help` prints the usage on stdout and exits 0. Any other `--` argument
prints `Unknown flag: <arg>` on stderr, with no `keep-alive` prefix, and exits
1; because scanning stops there, an earlier unknown flag wins over a later
`--help`. The first positional is the target, `<target>` defaults to `current`,
and later positionals are ignored.

A local start (`runStart`) first uses `duplicateStartRefusal` to read the supervisor
PID record. A live record refuses with
`keep-alive already running (pid=<pid>)`; a record whose identity cannot be
verified refuses with
`pid identity unknown for recorded keep-alive pid <pid> — refusing to start a duplicate`,
or with `keep-alive PID record is unreadable — refusing to start a duplicate`
when the pid itself is unreadable. A dead or reused pid lets the start proceed.
These refusals print on stderr and exit 1. Under `--json` they print
`{ "error": ..., "pid": ... }` on stdout, with no `ok` key.

Next the read-only exclusive-group gate runs on the target resolved by
`resolveTarget`. An unresolvable target skips the gate and spawns, and the
worker later records the failure. A refusal prints `keep-alive start: <refusal>`
on stderr and exits 1, for example
`keep-alive start: residency lifecycle refused <id> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`.
The in-flight profile-switch and store-unavailable forms from item 4 of the
enforcement list may also appear. Under `--json` it prints
`{ "ok": false, "pid": null, "error": "keep-alive start: <refusal>" }` on
stdout. If the CLI's own entry path is unknown, it prints
`Cannot determine bin path for supervisor` and exits 1. Otherwise a detached
worker is spawned, and the CLI waits up to 2 s for its pid file. Success prints
`keep-alive started pid=<pid> target=<target> log=<log>` and exits 0, or under
`--json` `{ ok, pid, target, log }`. No pid within 2 s prints
`keep-alive supervisor did not register a PID within 2s` and exits 1 (under
`--json`, `ok: false` and `pid: null`).

With a non-local `--node`, start (`runStartRemote`) calls the agent's `keepAliveStart` procedure in
`packages/remote/src/router.ts`. Success prints
`keep-alive started pid=<pid> target=<target> (remote)`. A refused reply prints
the agent's error text bare on stderr, or `keep-alive failed to start` when the
reply has none, and exits 1. `--json` prints the agent reply as is, and the exit
code follows its `ok`. A failed call prints
`keep-alive start: remote call to '<node>' failed: <message>` and exits 1.

Stop arguments (`applyStopArg` and `applyStopNameFlag`) accept `--json`; they also accept `--grace=<s>` only in that `=` form, so
`--grace 5` is refused as `Unknown flag: --grace`. The value goes through
`Number.parseInt`. A value above 60 refuses with
`keep-alive stop: --grace must be between 1 and 60` (`MAX_GRACE_SECONDS`). A
non-positive or non-numeric value is silently ignored and keeps the default of 10. `--name <workload>` or `--name=<workload>` names the workload, and a missing
or empty value refuses with `keep-alive stop: --name requires a value`. `--name`
takes the next token even when it starts with `--`. `-h`/`--help` prints the
usage on stdout and exits 0. Other `--` flags print `Unknown flag: <arg>` and exit 1, and
bare positionals are silently ignored.

The workload name resolution lives in
`packages/cli/src/commands/_workload-resolve.ts`. An explicit `--name` wins.
Locally, a single live workload is picked, then a single known one. Otherwise
the command refuses with
`keep-alive stop: no live workloads; pass --name <workload>`, or with the
`multiple workloads live (...)` or `multiple workloads on this node (...)`
forms. With a non-local `--node` it resolves from this machine's manifest store,
scoped to that node's `spec.node`; when none is assigned it refuses with
`keep-alive stop: no workloads assigned to node <node>; pass --name <workload>`.
Each refusal carries the `keep-alive stop: ` prefix and exits 1.

Local and remote stops alike (`executeStop`) go through the agent's `keepAliveStop` procedure,
in-process for a local node (#520), and `stopKeepAlive` in
`packages/core/src/keepAlive.ts` does the stop. A failed call prints
`keep-alive stop: call to 'local' failed: <message>` on local dispatch, or
`keep-alive stop: remote call to '<node>' failed: <message>`, and exits 1. A
node stop-fence refusal prints
`keep-alive stop: node <node> refused to stop <workload> (<reason>: <ids>); nothing was stopped`,
dropping the `: <ids>` part when the list is empty, where `<reason>` is
`LeasesActive`, `DrainInProgress`, `SessionsActive` or `SessionsUnknown`; it
exits 1. An unconfirmed stop prints
`keep-alive stop: node <node> could not confirm that <workload> stopped` and
exits 1. Success prints `stopped pid=<pid|none>`, with ` (SIGTERM)` appended
when the supervisor was signalled, and exits 0. `--json` prints the result
object and exits 1 when it is refused or `stopped` is false. The stop never
releases sessions; use `residency release-session` or `force-unload` as
described under [dynamic-residency.md](dynamic-residency.md#session-affinity).
The exclusive-group refusal above is item 4 of the enforcement list, and the
worker records its own lifecycle row as described just above in the residency
lifecycle states.

### Arguments, output and refusals of fleet snapshot and fleet status

Part of #522. The operator forms are `llamactl fleet snapshot [--all]` and
`llamactl fleet status`; the parsing and output described here live in
`packages/cli/src/commands/fleet.ts`. Bare `llamactl fleet` prints the usage on
stdout and exits 1. `-h` or `--help` as the subcommand prints the usage on
stdout and exits 0. There is no per-subcommand help: `fleet snapshot --help`
and `fleet status --help` ignore the flag and run. `help` is not special: it,
like any other unknown subcommand, prints `Unknown fleet subcommand:
<subcommand>` and then the usage on stderr, and exits 1; `aggregator` without
`serve` gets the same refusal. The journal-tail and aggregator serve
subcommands are not covered here.

A bare `snapshot` reads the latest entry from the local supervisor journal
through `readLatestFleetSnapshotFromJournal` (`packages/fleet-supervisor/src/snapshot-reader.ts`)
at `defaultFleetJournalPath` (`packages/fleet-supervisor/src/journal.ts`).
The journal is `$DEV_STORAGE/fleet-supervisor/journal.jsonl`, or
`~/.llamactl/fleet-supervisor/journal.jsonl` when DEV_STORAGE is unset; the
fallback applies only when DEV_STORAGE is unset, so an empty DEV_STORAGE reads
`/fleet-supervisor/journal.jsonl`. No flag selects another journal. Only
`fleet-snapshot` entries with a string `ts` count, and the entry with the
greatest `ts` wins with no filter on its `node` field; malformed lines are
skipped. The command
prints that entry as one compact JSON line on stdout and exits 0. A missing
journal, or a journal with no such entry, prints
`fleet snapshot: no local fleet-snapshot entry found` on stderr and exits 1.
`--all` is detected anywhere in the arguments; other arguments are ignored.

`--all` and `status` build the same rows. The local row is named by the
snapshot's own `node` field; when there is no local snapshot it is silently
left out. Peer rows come from `listPeers` (`packages/core/src/config/peers.ts`),
called with no arguments, so the global `--context` and `--cluster-config`
flags are ignored and the peers are the current context's cluster nodes that
pass all three filters: the kind is `agent` (the default when kind is unset),
the endpoint is an https URL, and the node is not the local node — it is not
named `local` and its endpoint is not `inproc://local`. A node with an http
endpoint, a non-agent kind, or the local name or endpoint therefore gets no
row, and the command says nothing about it. A context with no configured
cluster yields no peers. Each peer row is named by the peer's cluster node
name.

Peers are fetched by `createPeerFetch` (`packages/fleet-supervisor/src/peer-fetch.ts`)
with an 8 s timeout. Directly fetched peers get a GET `/v1/fleet/snapshot` on
the node endpoint. A 204 reply leaves that peer out; any other non-200 status
throws `peer <id> returned <status>`. A timeout throws
`peer <id> snapshot timed out after 8000ms`, and body-cap and
certificate-pinning errors throw too. Peers with tunnelPreferred set go
through the central tunnel relay (`callViaTunnelRelay`,
`packages/core/src/tunnel-relay.ts`), calling the agent procedure `fleetSnapshot`
rather than the HTTP path; a null result leaves that peer out. Their failures
carry the relay's own errors, not the direct-fetch ones: a timeout is
`tunnel-relay timed out after 8000ms`, and a relay HTTP error is
`tunnel-relay <status>: <text>`. Peers are fetched together, so one failing
peer fails the whole command: no rows print and the CLI exits non-zero with
that error. Rows are sorted by node name, and `workloads` is the number of
workloads in the snapshot.

Pressure comes from `DEFAULT_PRESSURE_THRESHOLDS` in
`packages/fleet-supervisor/src/loop.ts`: `HIGH` when free_mb is below 512 or
compressor_mb is above 2048, and `NORMAL` otherwise. The comparisons are
strict, so exactly 512 MB free or exactly 2048 MB of compressor reads `NORMAL`
here; the supervisor loop's own pressure breach uses inclusive bounds. This
readout never changes supervisor decisions.

`snapshot --all` prints the header
`node | free_mb | compressor_mb | workloads | pressure` and then one
`<node> | <free_mb> | <compressor_mb> | <workloads> | <pressure>` line per
row. `status` prints no header, one
`<node>: free_mb=<free_mb> compressor_mb=<compressor_mb> workloads=<workloads> pressure=<pressure>`
line per row, and ignores every argument. Both exit 0 even with no rows:
`--all` then prints only the header and `status` prints nothing. Neither has a
`--json` form. Coverage: `packages/cli/test/fleet.test.ts`.

## Qualification and promotion

The five qualification stages: `experimental`, `candidate`,
`validated`, `production`, `degraded`.

Ladder: `experimental` → `candidate` → `validated` → `production`.
`degraded` is an overlay, not a rung.

`effectiveStage` (`packages/core/src/qualification/stages.ts`): a pin
wins over the declared stage; `health.ok === false` yields `degraded`
while keeping the base stage visible as `baseStage`.

Routing (`packages/core/src/routing/catalog.ts`): an experimental
candidate is eligible only when the client pins the exact id and no
non-experimental candidate exists; otherwise it is rejected with
`experimental-excluded`.

`admissionConflict` (`packages/core/src/routing/catalog.ts`) judges a
healthy advertisement (neither experimental nor degraded) only against
healthy candidates and local routes, so a healthy advertisement is
admitted for an id held only by degraded or experimental peer or
advertised candidates. Local routes stay authoritative, even a degraded
one, as in `listClusterRoutes` (#896); a degraded advertisement is judged
against every non-experimental candidate and an experimental advertisement
against all candidates, so neither ever shadows or joins a healthy or
degraded holder. `insertCandidate` places an admitted advertisement in the
same healthy, degraded, experimental order as `compareDeployments`. The
embersynth bench scorer never picks an experimental rel as a fusion node's
`modelId`: it
reads stages through `embersynthQualificationStages`
(`packages/remote/src/config/embersynth.ts`), which is
`catalogQualificationStages` with pin overrides applied. `llamactl
embersynth promote-private <rel>` exits 1 for an experimental rel, with
stderr "experimental models are served only on an exact model pin and
never under fusion-private-first" (#725). (Part of #518): a degraded rel is
not refused. `llamactl embersynth promote-private <rel>` still exits 0 and
prints the routable text, then a final line `qualification=degraded: still
served, but embersynth ranks a node whose model is a degraded rel behind
nodes serving a healthy one`. The reason: the bench scorer gives a fusion
node whose `modelId` fell back to a degraded rel `DEGRADED_NODE_PRIORITY`
(`packages/remote/src/config/embersynth.ts`), which sits behind every healthy
bench band. The stage comes from `embersynthQualificationStages`, so
`applied` and `pin` rows count. Any other stage, or a rel with no stage,
leaves the output unchanged. The line is a signal only and never changes
routing, the YAML or the exit code. Under #728/#729 the ranked
replica hint never lifts an experimental replica over a non-experimental
one, and a session already bound to an experimental workload stays on it.

`benchCompare` (`packages/core/src/bench/compare.ts`) carries each row's
routing stage as `qualificationStage`, read through
`catalogQualificationStages`; the `promote-fastest-vision-model` runbook
never picks an experimental rel and reports excluded experimental rels on
the `excludedExperimental` field of the bench.compare step result; when
every benched installed multimodal rel is experimental the runbook returns
ok:false with an error listing the excluded rels and stating that
experimental models are served only on an exact model pin and never as a
preset default; a refused `llamactl.catalog.promote` step fails the
runbook before `llamactl.embersynth.sync`.

Bench scorers rank a degraded rel behind every healthy rel (#518): the
embersynth bench scorer (`summarizeBenchForMachine`,
`packages/remote/src/config/embersynth.ts`) picks a fusion node's `modelId`
from the fastest bench row that is neither experimental nor degraded and
falls back to the fastest degraded row only when the machine has no such
row, and the `promote-fastest-vision-model` runbook ranks a degraded rel
behind every healthy rel, promoting a degraded rel only when every eligible
rel is degraded. A degraded rel is demoted, not excluded: it stays eligible,
unlike an experimental one. Across nodes, a fusion node whose `modelId` fell
back to a degraded rel is advertised at priority 9
(`DEGRADED_NODE_PRIORITY`), behind every healthy bench band (1 to 8) and the
unbenched default 5 and ahead of the cloud provider default 10, so the
`preferLowerPriority` profiles prefer any node serving a healthy model; every
degraded node shares that priority.

The MCP `llamactl.embersynth.sync` result reports that fallback (#518): dry-run
and wet alike it carries `degradedNodes`, listing `{ id, modelId }` for each
generated node whose `modelId`'s routing stage (read through
`embersynthQualificationStages`) is degraded, and the key is omitted when no
node fell back to a degraded rel. The audit record and the YAML are unchanged,
and the flag is a signal only: it reports which generated nodes the demotion
above applies to, without changing which nodes exist. Coverage is
`packages/mcp/test/embersynth-sync-degraded-nodes.test.ts`.

`llamactl composite apply --dry-run`
(`packages/cli/src/commands/composite.ts`) ends each workload component line
with `workload/<name> qualification=<stage>` when the line's rel target has
the routing stage experimental or degraded. The stage is read through
`catalogQualificationStages`, so a builtin or custom catalog stage counts and
a pin wins over it. `<name>` is the workload's `spec.node`. Alias targets,
other stages and non-workload components are unchanged, and the wet apply
output is unchanged. The suffix never changes the dry-run result or the exit
code. Coverage is `packages/cli/test/composite-apply-dry-run-qualification.test.ts`.

The CLI reports the same fallback (#518): `llamactl embersynth sync` and
`llamactl embersynth init` (`packages/cli/src/commands/embersynth.ts`) print,
after their summary, one
`qualification=degraded: node <id> serves <modelId> at priority <priority>`
line per generated node whose `modelId`'s routing stage (read through
`embersynthQualificationStages`) is degraded, in node order, and print no line
otherwise. The line never changes the YAML or the exit code. Coverage is
`packages/cli/test/embersynth-sync-degraded-nodes.test.ts`.

`/v1/models?include=declared` reads the same stages: each `unavailable`
entry's `qualification.stage` is the routing stage from
`catalogQualificationStages` (so a pin replaces the catalog stage), and a
`declared` entry whose id's routing stage is experimental carries
`experimental: true`, the same flag a `data` entry carries. Neither array
is routable, so the flags only report; they change no routing decision.

The degraded stage is reported the same way (#518): a `data` entry whose
winning route is degraded carries `degraded: true`, and a `declared` entry
whose id's routing stage is degraded carries `degraded: true`; an
experimental route or stage never also carries `degraded`, because
experimental wins (`isDegradedRoute`, `packages/core/src/routing/capabilities.ts`).
Because the legacy order ranks a healthy route ahead of a degraded one, a
`data` entry carries the flag only when no healthy route serves the id.
The flag only reports; it changes no routing decision.

Peer-advertised qualification stages (#518): the `include=local-routes` fleet
snapshot (`buildLocalRoutesSnapshot`, `packages/remote/src/routes/fleet.ts`)
labels a workload `llamactl.io/qualification: experimental` when any of its
routes is experimental — a catalog row, an applied or pin override, or an
explicit label — and `llamactl.io/qualification: degraded` when any of its
routes carries the degraded stage. Experimental wins whenever a workload has
both kinds of route, whatever the route order, and a workload with neither
advertises no label at all. The peer poller (`collectPeerWorkloads`,
`packages/remote/src/server/peer-snapshot-poller.ts`) forwards only the
experimental and degraded stages onto each model id and advertises no other, so
the existing peer admission and catalog exclusion apply on other nodes,
including a peer's `ModelHost` alias ids and node-local pins. A peer can add an
exclusion or a demotion but never lift a stage: a degraded peer label never
lifts an inherited experimental stage, and the other non-experimental peer
stages (validated, candidate, production) are not propagated, so a peer route
still inherits this node's stage by exact id. Admission
(`admitPeerRoute`, `packages/core/src/workloadRuntime.ts`): a healthy peer —
neither experimental nor degraded — is admitted for an id held only by degraded
or experimental peer routes, which is what lets the unified ranker place the
degraded peer in its existing degraded tier behind the healthy one; local routes
stay authoritative, so a healthy peer is not admitted over any non-experimental
local route, a degraded local route included, and one healthy peer still closes
the id. The legacy (flag-off) order ranks a degraded route behind a healthy one
and ahead of an experimental one, so a healthy route leads the legacy
`/v1/models` listing and legacy chat forwarding: `orderedProxyRoutes`
(`packages/core/src/openaiProxy.ts`) and `compareDeployments`
(`packages/core/src/routing/catalog.ts`) carry the same healthy, degraded,
experimental tier. A second admitted peer route for the same id still logs a
route-map collision, which keeps the healthy route. When a fleet-supervisor
journal snapshot is served in preference to the fallback,
`readFleetSnapshotOrLocalRoutes` overlays the same qualification label onto each
journal workload whose workload name matches an
experimental or degraded local route — only for callers asking
`include=local-routes` (the peer poller over HTTP and tRPC). Without
`include=local-routes` the journal snapshot is served unchanged, a journal
workload with no experimental or degraded local route of the same workload name
carries no label, and an empty journal workload list or a failing route listing
serves the journal unchanged.

`proposePromotion` (`packages/core/src/qualification/promotion.ts`)
applies the first matching check, in source order: `frozen`, `pinned`,
`degraded`, `terminal-stage`, `no-thresholds`,
`insufficient-evidence`, `below-threshold`. A proposal moves exactly
one rung up the ladder. No threshold defaults ship — thresholds are
entirely caller-configured.

The promotion metrics (`PROMOTION_METRICS`): `firstAttemptSuccess`,
`repairSuccess`, `toolCallCorrectness`,
`structuredOutputValidity`, `regression`, `improvement`,
`memoryStability`, `runtimeReliability`.

Threshold keys (`PromotionThresholdsSchema`, all required, ranges from
zod):

| key                           | range           |
| ----------------------------- | --------------- |
| `minEvaluatedTasks`           | integer, >= 0   |
| `minFirstAttemptSuccess`      | ratio, 0 to 1   |
| `minRepairSuccess`            | ratio, 0 to 1   |
| `minToolCallCorrectness`      | ratio, 0 to 1   |
| `minStructuredOutputValidity` | ratio, 0 to 1   |
| `maxRegression`               | ratio, 0 to 1   |
| `minImprovement`              | number, -1 to 1 |
| `minMemoryStability`          | ratio, 0 to 1   |
| `minRuntimeReliability`       | ratio, 0 to 1   |

`autoApply` defaults to false. `applyPromotion` returns `skipped` for a
`none` decision, returns `proposed` unless `autoApply` is set AND a
writer is injected; `autoApply` without a writer writes nothing.

`writePresetOverride` (`packages/core/src/presets.ts`) refuses to promote a
rel whose stage is `experimental`, read through `catalogQualificationStages`,
so a later pin to a non-experimental stage lifts the refusal; experimental
models are served only on an exact model pin and never as a preset default.
Every promotion surface enforces it: `llamactl catalog promote` exits 1 with
the refusal on stderr, the `promote` procedure rejects with `BAD_REQUEST`, and
the MCP `llamactl.catalog.promote` tool returns `ok: false` (a dry run reports
`refused` instead of previewing a write).

`resolvePreset` skips an env or file preset override whose rel is experimental, read through `catalogQualificationStages` (so pins count), and falls through to the next layer. Each skip is reported on `skippedExperimental` in layer order. This covers a row written before the rel was pinned experimental, and every `resolveTarget` caller (server start, keepAlive, bench, workload apply) and `recommendationsForProfile`. When the builtin itself is pinned experimental (a pin row set after the rel was promoted), no lower layer exists to fall back to, so the builtin default is returned even when it is pinned experimental.

`recommendationsForProfile` copies `skippedExperimental` onto each recommendation row when it is non-empty. `llamactl recommendations`, local or `--node`, appends `skipped-experimental=<source>:<rel>` entries, comma-separated in layer order, after any `promoted=` note, and the row then shows the layer that actually won. The qwen and qwen27 rows never carry the field.

`recommendationsForProfile` sets `qualificationStage` on a recommendation row when the effective stage of the row's resolved rel is `experimental` or `degraded`. The stage comes from `catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`): the catalog stage overlaid by `applied`, then `pin` rows. This applies to every row, including the `qwen` and `qwen27` rows. Any other stage, or a rel with no stage, omits the key, so those rows are unchanged. The field is a signal only: preset resolution and promotion are unchanged, so a degraded promoted rel is still served, and a skipped experimental override does not flag the builtin row that replaced it. `llamactl recommendations` appends ` qualification=<stage>` after the `promoted=` and `skipped-experimental=` notes (`formatRow`, `packages/cli/src/commands/recommendations.ts`), and its `--help` text describes the suffix. With `--node`, the target agent's `recommendations` procedure (`packages/remote/src/router.ts`) builds the rows, so the stage reflects that node's catalog and qualification overrides file.

`llamactl qualification evidence --db <matrix.db> --model <name> --map <file.json> [--run-id <id>] [--baseline-run-id <id> [--baseline-model <name>]]`
builds promotion evidence from eval matrix cells plus an optional baseline
run. The adapter module is `qualificationEvidenceFromCells` (Part of #518,
`packages/eval/src/qualification/evidence.ts`).

The map file is a JSON object with a `metrics` key mapping absolute metric
names (`firstAttemptSuccess`, `repairSuccess`, `toolCallCorrectness`,
`structuredOutputValidity`, `memoryStability`, `runtimeReliability`) to
target workload names. `regression` and `improvement` are refused in the
map: they are computed from a baseline run, never declared in the map.
Each workload list is deduplicated; at least one metric key is required.

Evidence is computed as the n_rows-weighted mean of `primary_metric_value`
for each mapped metric, over the selected cells' workloads.
Latest-cell selection picks the cell with the greatest `finished_at` per
workload, with `run_id` breaking ties; `--run-id` restricts the candidate
pool to a single run. `evaluatedTasks` sums `n_rows` over all distinct
selected candidate cells (a workload mapped to multiple metrics is
counted once).

A selected cell with `n_rows` of 0 or less counts as missing
(`qualificationEvidenceFromCells` in `packages/eval/src/qualification/evidence.ts`):
latest-cell selection does not skip unscored cells, so when the latest
cell for a mapped workload is unscored the command exits 1 with `no
matrix cell for model <m> workload <w> (metric <metric>)`, even if an
earlier run scored it; `--run-id <id>` picks the scored run. A selected
baseline cell with `n_rows` of 0 or less is likewise a missing baseline
cell, for a workload that has a candidate cell.

With a baseline (`--baseline-run-id` plus `--baseline-model`, defaulting
`--baseline-model` to `--model`), `regression` is the fraction of
compared workloads whose `primary_metric_value` dropped below the
baseline (per `compareMetric`), and `improvement` is the n_rows-weighted
mean delta. Without `--baseline-run-id` the evidence carries no
`regression` or `improvement`, so `propose` answers `insufficient-evidence`.

The evidence ref format is
`matrix:<model>@<run ids>;baseline=<model>@<run id>`
when a baseline is set, or
`matrix:<model>@<run ids>` otherwise.

Three refusal paths:

- **missing-cells**: `no matrix cell for model <m> workload <w> (metric
<metric>)` for a missing candidate cell, or `no baseline matrix cell for
model <bm> run <id> workload <w>` for a missing baseline cell.
- **baseline-is-candidate**: `baseline run <id> is the candidate cell for
model <m> workload <w>` when a baseline cell's run_id and model match
  the candidate cell's.
- **ZodError**: `invalid map file '<path>'` for an invalid map file, or
  `invalid evidence from matrix cells` for evidence values out of range
  (such as a percent-scaled `primary_metric_value`).

The command opens the matrix db read-only and never writes the overrides
file, the db, or any state — it is strictly read-only.

### Reading `llamactl recommendations` output

Part of #522. `llamactl recommendations` (`packages/cli/src/commands/recommendations.ts`) prints
the preset ladder a machine profile would serve: one block per profile, one row per target slot,
with the class, scope, quant, ctx and rel that resolution picked. It only resolves and reports —
nothing is pulled, promoted or started.

Usage is `llamactl recommendations [current|all|<profile>]`. `-h` or `--help` anywhere in the
arguments prints the usage on stdout and exits 0. The first argument is the requested profile and
defaults to `current` (`args[0] ?? "current"`); later arguments are ignored.
`expandRequestedProfile` (`packages/core/src/recommendations.ts`) maps that argument: `all` prints
one block per profile, in the order `mac-mini-16g`, `balanced`, `macbook-pro-48g`, `large-128g`,
`small-16g`, `standard-48g`, `large-64g`, `large-96g`;
`current` or an empty string uses the active profile. The active profile comes from
`resolveProfile` (`packages/core/src/profile.ts`): `LLAMA_CPP_MACHINE_PROFILE` when it normalizes,
and when `LLAMA_CPP_MACHINE_PROFILE` is unset or does not normalize, the active profile is
detected from installed memory (`profileFromMemory`). Any other name goes through
`normalizeProfile`, which accepts aliases such as `mini` and `16g`, `mid` and `32g`, `mbp`, `48g`
and `large`. The `64g`, `96g` and `128g` aliases select their respective large profiles;
an unrecognized profile name is not refused and falls
back to the active profile. Every local path exits 0.

Automatic detection preserves the 16 and 48 GiB Mac profile IDs on macOS. Other platforms use
`small-16g` and `standard-48g` at those capacities. Unknown memory selects `balanced`.
The `env --json` response includes `LLAMA_CPP_MACHINE_PLATFORM`, `LLAMA_CPP_MACHINE_MEMORY_BYTES`,
`LLAMA_CPP_MACHINE_MEMORY_TIER` and `LLAMA_CPP_MACHINE_PROFILE_SOURCE` from the selected node.

Each block is a `profile=<profile>` line, then one row per slot in the order `best`, `vision`,
`balanced`, `fast`, `qwen`, `qwen27`, then a blank line after each profile block. A row is two
spaces, then `<target> <label> class=<class> scope=<scope> quant=<quant> ctx=<ctx> model=<rel>`,
with the leading fields right-padded so the columns line up: target width 9, label width 24,
class width 11, scope width 16, quant width 6, ctx width 6; padding never truncates, so a long
label simply pushes the tail of that row to the right. The `promoted=`, `skipped-experimental=`
and `qualification=` notes follow the model rel in that order and mean what they mean in the
paragraphs above. The `best`, `vision`, `balanced` and `fast` rels come from `resolvePreset`
(`packages/core/src/presets.ts`) — env, then file, then builtin — while the `qwen` and `qwen27`
rels are fixed per profile.

A rel that no catalog row covers still prints a row: the label is the file basename, the row shows
`class=custom`, the scope is the slot name, and `quant=` is the short label `quantFromRel`
(`packages/core/src/quant.ts`) reads off the rel name. A slot pointed at such a rel by a preset
override file carries the `promoted=file` note like any other override.

`ctx` comes from a fixed per-profile table: ctx is the per-profile table value and is not read from
the environment, so `LLAMA_CPP_*_CTX_SIZE` never changes this output — the `all` view has to report
the ctx of the profile it is showing, not of the machine running the command. A rel starting with
`Qwen3.6-35B-A3B-GGUF/` or `Qwen3.5-27B-GGUF/` uses the qwen table: 16384 for `mac-mini-16g`,
32768 for `balanced`, 65536 for `macbook-pro-48g`, 131072 for `large-128g`. Every other rel uses
the gemma table: 16384, 24576, 32768 and 65536 for the same four profiles, which is why a promoted
custom rel shows a gemma-sized ctx. The new 16 GiB profile uses the 16 GiB context defaults,
48 and 64 GiB profiles use the 48 GiB defaults, and 96 GiB uses the 128 GiB defaults.

Under each row, an `hf=` line is indented 13 spaces and reads
`hf=repo=<repo> downloads=<downloads> likes=<likes> updated=<updated> task=<task> file=<file>`,
with `n/a` standing in for any field the payload lacks (`summaryForRel`,
`packages/core/src/hf.ts`). It prints only when the rel has a catalog repo and model info was
fetched or read from the cache, so no `hf=` line prints when the rel has no catalog repo (an
off-catalog rel), or when the lookup is disabled or nothing was fetched or cached.
`LOCAL_AI_RECOMMENDATIONS_SOURCE` set to `off`, `none`, `local`, `false`, `FALSE` or `0` disables
the lookup, cached entries included, and the cache TTL is `LOCAL_AI_HF_CACHE_TTL_SECONDS`.

With `--node` (or `-n`) the same blocks come from the target agent. The CLI checks `isLocalDispatch`
(`packages/cli/src/dispatcher.ts`) and, when the effective node is not a local node, queries the
`recommendations` procedure (`packages/remote/src/router.ts`), whose input defaults to `current`,
then prints the returned rows in the format above. The effective node is either the explicit
`--node` or the current context's `defaultNode`, so the agent path runs whenever the effective node
is not a local node, whether from an explicit `--node` or from the current context's `defaultNode`.
A node counts as local when the current context's cluster lists it with an endpoint equal to
`LOCAL_NODE_ENDPOINT`, or, when the context or cluster does not list it, when it is named `local`;
a node named anything else whose endpoint is `LOCAL_NODE_ENDPOINT` stays on the local path.
`current`, the fallback, the presets and the HF lookup then resolve on that node, so the rows
describe that machine rather than the one the command was typed on.

### Reading `llamactl discover` output, arguments and refusals

Part of #522. `llamactl discover` (`packages/cli/src/commands/discover.ts`) queries Hugging Face
for GGUF discovery candidates and classifies them against the curated catalog. It only reports —
nothing is pulled, promoted or started.

Usage is `llamactl discover [filter] [profile] [limit]`. `-h` or `--help` anywhere in the arguments
prints the usage on stdout and exits 0. The arguments are positional by index: the filter defaults
to `other`, then the profile, then a limit read with `Number.parseInt`; later
arguments are ignored. Note that there is no `--json` flag: a `--json` argument is not refused but
read as a positional, so as the first argument it falls through to the repo substring match below and matches
no row.

The filter goes through `filterMatches` (`packages/core/src/discovery.ts`). `all` or an empty filter
keeps every row. `other`/`new` keep repos the catalog does not know, and `curated`/`known` keep
repos it does. `reasoning`/`multimodal`/`general` match the class. `fits-16g`/`fits-32g`/
`fits-48g`/`fits-128g` keep only `excellent` or `good` fits, and they force the profile
(`mac-mini-16g`, `balanced`, `macbook-pro-48g`, `large-128g`) whatever profile argument is given.
Any other value matches the class exactly, or matches when it appears anywhere in the repo id,
ignoring case, which is why operators can type `discover qwen3`.

The profile goes through `profileForDiscovery` (`packages/core/src/discovery.ts`): `current`, empty
or absent uses the active profile (`LLAMA_CPP_MACHINE_PROFILE` as resolved). Any other name goes
through `normalizeProfile`, which accepts aliases such as `mini` for `mac-mini-16g`. An unrecognized
name is not refused and falls back to `macbook-pro-48g`, unlike `recommendations`, whose unknown
name falls back to the active profile.

Defaults come from the environment (`packages/core/src/env.ts`): the limit defaults to
`LOCAL_AI_DISCOVERY_LIMIT`, which is `24`, and a non-positive or unparsable env value also gives 24.
The feed author is `LOCAL_AI_DISCOVERY_AUTHOR` (default `unsloth`) and the search is
`LOCAL_AI_DISCOVERY_SEARCH` (default `GGUF`). Both are env-only, with no CLI argument. The feed is
the HF models API sorted by downloads (`fetchDiscoveryFeed`, `packages/core/src/hf.ts`).

Refusal: when discovery returns no result, the command prints
`Unable to fetch Hugging Face discovery feed` on stderr with nothing on stdout, and exits 1. That
happens when `LOCAL_AI_RECOMMENDATIONS_SOURCE` is `off`, `none`, `local`, `false`, `FALSE` or `0`
(`hfEnabled`, `packages/core/src/hf.ts`), or when the fetch fails and no cache entry exists at all,
or when the body is not JSON and cannot be parsed.

Output: the header line is `filter=<filter> profile=<profile> author=<author> limit=<limit>`. With
zero rows it prints `  no-discovery-results` and exits 0. Every printed row exits 0 too. Each row
prints as two lines. The first is two spaces, then class, fit, `status=`, `quant=`, `size=`,
`vision=` and `repo=`, with padded widths class 11, fit 10, status 11, quant 6, size 10 and vision
11; padding never truncates, so a long field simply pushes the tail of that row to the right. The
second is indented 13 spaces:
`file=<file> downloads=<downloads> likes=<likes> updated=<updated> task=<task> rel=<rel>`, with
`task` reading `n/a` when HF gives no pipeline tag. The status comes from `curatedStatusForRepoFile`
(`packages/core/src/catalog.ts`): `curated` when the rel is catalogued, `family-known` when only the
repo is, otherwise `new`. Vision is `ready`, `needs-mmproj` or `text`. A `new` row adds a third line
indented 13 spaces, `try: llama-candidate-test <repo>`, which names the zsh helper rather than
`llamactl candidate test`. Rows are sorted by fit score (excellent > good > fair > poor > unknown),
then by downloads descending, then by repo ascending. A repo with no eligible GGUF sibling
(`eligibleGgufSiblings`, `packages/core/src/discovery.ts`) is dropped.

Qualification flag (#518, PR #1380): on the local path, a row whose rel has the routing stage
`experimental` or `degraded` from `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`) ends its second line with `qualification=<stage>`. This is
a signal only: an experimental rel is served only on an exact model pin and a degraded one is ranked
behind healthy routes.

With `--node` (or `-n`) the same rows come from the target agent. The CLI checks `isLocalDispatch`
(`packages/cli/src/dispatcher.ts`) and, when the effective node is not a local node, queries the
`discover` procedure (`packages/remote/src/router.ts`) with filter, profile and limit. The profile,
the fit columns and the catalog status resolve on that node. Those rows are not annotated with a
qualification flag, because stages are node-local.

Coverage: `packages/cli/test/discover-qualification.test.ts` and
`packages/cli/test/discover-recommendations-cli.test.ts`.

### Running the cost-snapshot runbook: params, steps and output

Part of #522. The command is `llamactl runbook run cost-snapshot [--dry-run] [--params
<json>]` (`packages/cli/src/commands/runbook.ts`). The CLI arguments, the `--params` refusals and
the pretty-JSON printing are the ones described in the next section, Running the
promote-fastest-vision-model runbook, so this section covers only what is specific to
`cost-snapshot`. `llamactl runbook list` describes it as reading `~/.llamactl/usage/*.jsonl` over
the last N days, with no mutations.

The runbook (`packages/agents/src/runbooks/cost-snapshot.ts`) makes one tool call,
`nova.ops.cost.snapshot`. It is the only runbook whose tool is not a `llamactl.*` tool:
`runRunbook` (`packages/agents/src/harness.ts`) mounts both `@llamactl/mcp` and `@novaproto/mcp`
in-process for every run and sends a tool whose name starts with `nova.` to the Nova server. The
usage window, the files read and the per-provider and per-model grouping are computed by that
tool, not by the runbook. Because the tool runs in the CLI's own process, the snapshot covers the
machine that ran the command; there is no `--node` and no dispatch to an agent.

Params. The schema has two keys: `days`, an integer from 1 to 90 that defaults to 7, and `topN`,
an integer from 1 to 20 that defaults to 5. A value outside those bounds, a fraction or a
non-number such as `"7"` is refused before any tool is mounted, with
`runbook: runbook cost-snapshot: invalid params — <issues>` on stderr and exit 1. The schema is
not strict, so unknown keys are dropped: a misspelled `--params '{"day":30}'` runs the default
7-day window.

Only `days` reaches the tool: the call's arguments are `{ days }`, and `topN` is applied
afterwards by the runbook, which keeps the first `topN` rows of the tool's `byProvider` and
`byModel` arrays in the order the tool returned them. The runbook does not sort or re-rank them.

Dry run. The step records `dryRun: false`, and `--dry-run` changes nothing, because the runbook
calls no mutation tool.

Step result and log. The one step result is `filesScanned`, `totalRequests` and `totalTokens`.
After the call the runbook writes one log line on stderr:
`cost-snapshot: <totalRequests> requests / <totalTokens> tokens across <filesScanned> file(s) in
window <windowSince> → <windowUntil>`

Summary. `summary` carries eight keys: `windowSince`, `windowUntil`, `filesScanned`,
`malformedLines`, `totalRequests`, `totalTokens`, `topProviders` and `topModels`. Each
`topProviders` and `topModels` row is the tool's group row, passed through unchanged; its
`CostGroup` type declares `key`, `requestCount`, `promptTokens`, `completionTokens`, `totalTokens`
and `avgLatencyMs`, which is more than the source's header comment lists.

Failures. A tool reply that is not JSON fails the run with `tool returned non-JSON: <text>` as
`error` (`parseToolJson`, `packages/agents/src/types.ts`); a JSON reply without the `byProvider`
or `byModel` array also fails it, with the runtime's TypeError message. In both cases
`runRunbook` returns `ok: false` with an empty `steps` array, no log line is written, and the
command prints the result and exits 1.

Healer tier. `RUNBOOK_TIERS` in `packages/agents/src/healer/severity.ts` gives `cost-snapshot`
tier 1, the read-only tier, the same as `audit-fleet`.

Covered by `packages/agents/test/cost-snapshot.test.ts`,
`packages/agents/test/runbook-registry-harness.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/522-cost-snapshot-runbook-params-steps-output.test.ts`.

### Running the promote-fastest-vision-model runbook

Part of #522. `llamactl runbook` (`packages/cli/src/commands/runbook.ts`) runs a named,
parameterized operator script that chains MCP tools end to end. The harness
(`packages/agents/src/harness.ts`) mounts `@llamactl/mcp` in-process, so what a runbook calls is
the same tool surface an MCP client sees. A bare `llamactl runbook`, `help`, `-h` or `--help`
prints the usage on stdout and exits 0.

`llamactl runbook list` prints one line per runbook — `<name>`, a tab and `<description>` — in
registry order (`packages/agents/src/runbooks/index.ts`): `promote-fastest-vision-model`,
`audit-fleet`, `cost-snapshot`, `drain-node` and `onboard-new-gpu-node`. Any other subcommand
prints `unknown runbook subcommand: <subcommand>`, a blank line and the usage on stderr, and
exits 1.

`llamactl runbook run <name> [--dry-run] [--params <json>]` refuses malformed arguments on stderr
and exits 1. A missing name, or one starting with `--`, gives `runbook run: name is required`
followed by the usage; `-h` in name position is taken as a name, so it gives
`runbook: unknown runbook: -h`. `--params` with no value, or with an empty value, gives
`--params requires a JSON value`. A value that is valid JSON but not an object — `null`, an array,
a number — gives `--params must be a JSON object`, and unparseable JSON gives
`--params: invalid JSON (<message>)`. `--params` always consumes the next token, even one starting
with `--`, so `--params --dry-run` is a JSON refusal rather than a dry run. The written-together
form `--params=<json>` and any other flag give `unknown flag: <flag>`, a blank line and the usage,
where `<flag>` is the whole argument as typed. Repeating the flag is allowed and the last
`--params` wins. `llamactl runbook run <name> --help` prints the usage on stdout and exits 1:
help in argument position is informational, so it never runs the runbook.

Two further refusals come from `runRunbook` (`packages/agents/src/harness.ts`), which checks them
before any MCP tool is mounted, so neither one ever reaches a tool. An unknown name gives
`runbook: unknown runbook: <name>`; a params schema refusal gives
`runbook: runbook promote-fastest-vision-model: invalid params — <issues>`. Both are written to
stderr and both exit 1.

The params schema of `promote-fastest-vision-model`
(`packages/agents/src/runbooks/promote-fastest-vision-model.ts`) has one key, `profile`, one of
`mac-mini-16g`, `balanced`, `macbook-pro-48g`, `large-128g`, `small-16g`, `standard-48g`, `large-64g` and `large-96g` — a hand-copied mirror of
`MACHINE_PROFILES` (`packages/core/src/types.ts`), because `packages/agents` does not depend on
`@llamactl/core`. Without it the runbook promotes on all eight profiles, in that order; with
`--params '{"profile":"<profile>"}'` it promotes on that one only. The schema is not strict, so
unknown keys in `--params` are dropped rather than refused: a misspelled `profile` key fans out to
all eight profiles, so `--params '{"profle":"balanced"}'` promotes everywhere.

Because the MCP server runs in-process, every step acts on the machine that ran the command: the
bench rows come from this node's bench TSVs through `llamactl.bench.compare`
(`packages/mcp/src/tools/reads.ts`), the preset overrides file is the one
`llamactl.catalog.promote` writes (`packages/mcp/src/tools/mutations.ts`), and the YAML is the
embersynth.yaml `llamactl.embersynth.sync` writes (`packages/mcp/src/tools/embersynth.ts`).
`runbook` takes no `--node` and never dispatches to an agent.

Step 1 calls `llamactl.bench.compare` with `classFilter: "multimodal"` and `scopeFilter: "all"`.
A row is eligible when it is installed, tuned, and its `gen_tps` parses as a finite number, so a
recorded `gen_tps` of 0 is eligible and a row whose `gen_tps` is not numeric is not. Experimental
rels are excluded rather than ranked. Candidates are then ordered by tier, healthy before
degraded, and by `gen_tps` descending inside each tier, so a degraded rel is picked only when
every eligible rel is degraded, as the #518 paragraphs above describe. The step records
`dryRun: false` even under `--dry-run`, because reading the bench TSVs mutates nothing. Its result
carries `inspected`, `candidates`, `top` (the winning rel, `null` when there is none) and, when
non-empty, `excludedExperimental`. With no candidate the runbook fails: it returns the
all-experimental error described above when every benched installed multimodal rel was excluded as
experimental, and otherwise
`no installed multimodal models with a recorded bench run — pull + bench one first`. When a
candidate exists it logs `promote-fastest-vision-model: top candidate <rel>` on stderr.

Step 2 calls `llamactl.catalog.promote` once per profile with `preset: "vision"` and the winning
rel, and records the tool's payload verbatim as that step's result. A dry-run payload
(`packages/mcp/src/tools/mutations.ts`) carries `dryRun`, `file`, `prior`, `next` and `message`,
plus `refused` when the promotion would be refused; `prior` is the row being replaced, or `null`.
A wet payload is `ok: true` with `promotions`, the override rows after the write, or `ok: false`
with `error`. A wet `ok: false`, or a string `refused` on a dry run, fails the runbook with
`llamactl.catalog.promote refused <rel> for profile <profile>: <reason>` before
`llamactl.embersynth.sync` runs. The reason is the `refused` text on a dry run and the `error` text
on a wet one. There is no rollback, so in a wet run the profiles promoted before the refusal keep their
new rows.

Step 3 calls `llamactl.embersynth.sync` with `dryRun` taken from `--dry-run`, and records its
payload the same way. A dry-run result carries `dryRun`, `path`, `priorExists`, `nodes`,
`profiles` — an array of profile ids — and `syntheticModels`. A wet result carries `ok`, `path`,
`nodes`, `profiles` — a count — and `syntheticModels`. Both add `degradedNodes` when it is
non-empty.

The whole result — `{ ok, steps: [{ tool, dryRun, result }], error? }` — is printed as
pretty-printed JSON on stdout, and the command exits 0 only when `ok` is true. An exception thrown
while a step runs is caught by `runRunbook`, which reports `ok: false` with the message as `error`,
and because that handler builds a fresh result the `steps` array is empty: the steps that already
ran are discarded, so such a failure says nothing about what was already written. A tool reply
that is not JSON is the usual cause, and its message reads `tool returned non-JSON: <text>`.

Covered by `packages/agents/test/promote-fastest-vision-model.test.ts`,
`packages/agents/test/promote-fastest-vision-model-degraded.test.ts`,
`packages/agents/test/promote-fastest-vision-model-experimental.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/522-promote-fastest-vision-runbook.test.ts`.

### Running the drain-node runbook

Part of #522. `llamactl runbook run drain-node --params '{"node":"<node>"}'` runs
`packages/agents/src/runbooks/drain-node.ts` through the in-process MCP harness
(`packages/agents/src/harness.ts`). The CLI arguments, the `--dry-run` flag and the JSON
printing are the ones described in the section above (`packages/cli/src/commands/runbook.ts`).
The runbook is registered in `packages/agents/src/runbooks/index.ts`. It acts on this
machine's workload store and the current kubeconfig context, never on an agent.

`node` is required, a non-empty string. `keepNode` is a boolean and defaults to `false`. A
missing or empty node, or a non-boolean keepNode such as "true", is refused before any tool
is mounted with `runbook: runbook drain-node: invalid params — <issues>`, and the command
exits 1. The schema is not strict, so unknown keys in `--params` are dropped:
`--params '{"node":"<node>","keep_node":true}'` still removes the node.

Step 1 is `llamactl.workload.list` (`packages/mcp/src/tools/reads.ts`). It records
`{ total, matching }` with `dryRun: false` even under `--dry-run`. The list holds ModelRun
and ModelHost rows, and each row's node is matched exactly against `spec.node`. Next comes
one `llamactl.workload.delete` step per matching row, in list order
(`packages/mcp/src/tools/mutations.ts`), each with `dryRun` taken from `--dry-run`. When
nothing matches there is no delete step. The header comment's "single dry-run step" is stale.
Last is `llamactl.node.remove`, which is skipped when `keepNode` is true.

Every payload is recorded verbatim as that step's result. A wet delete returns
`{ ok: true, removed, manifest }`; it goes through `deleteWorkload`
(`packages/remote/src/workload/store.ts`). A dry-run delete carries `found`, `kind`, `node`,
`rel` and `message`, plus `qualificationStage` for an experimental or degraded rel. A wet
node.remove returns `ok: true` with `removed: true` and the node row, or `removed: false`
with `node: null` when the node is absent. Its dry run carries `found`, `node` and `message`,
where the message is `would remove node ...` or `no node named <node> in the current cluster`.
Every delete and remove call, dry-run ones included, writes an MCP audit entry through
`appendAudit`.

`summary` carries `node`, `drainedWorkloads` and `nodeRemoved`. `drainedWorkloads` lists the
matching names even under `--dry-run`. `nodeRemoved` is `!keepNode`, so it reads true even
under `--dry-run` and even when node.remove reported `removed: false`; read the step result
instead. On stderr the runbook logs `drain-node: removed <n> manifest(s) on <node> + node`,
or the same line ending ` (node kept)`, even under `--dry-run`. The runbook never checks a
delete or remove payload, so `ok` is true whenever no step throws. A throw is the non-JSON
reply `tool returned non-JSON: <text>` (`packages/agents/src/types.ts`) or a tool error. On a
throw, `runRunbook` returns `ok: false`, the `steps` array is empty, node.remove does not
run, and manifests deleted before the throw stay deleted. The runbook calls no stop tool, so
a running llama-server keeps running: stop it with `llamactl server stop --node <node>`, as
the runbook's description says.

Covered by `packages/agents/test/drain-node.test.ts`,
`packages/agents/test/runbook-drain-onboard-steps.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/522-drain-node-runbook-params-steps-output.test.ts`.

### Reading the qualification flag in bench show, history and compare

`llamactl bench show <target>` reads the target rel's effective stage through
`catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`): the catalog row's
`qualification.stage`, overlaid first by the `applied` rows and then by the `pin` rows of
the qualification overrides file. When that stage is `experimental` or `degraded`, the
command prints a final `qualification=<stage>` line after
`launch_args=`. Both records carry it: the tuned record and the
`legacy` fallback record (`runShow`, `packages/cli/src/commands/bench.ts`).

`llamactl bench history [target]` appends ` | qualification=<stage>` to the current and legacy rows whose
rel is flagged, so a row that would otherwise print unchanged ends with the stage
(`collectHistoryLines`, `packages/cli/src/commands/bench.ts`).

`llamactl bench compare [class] [scope]` appends ` qualification=<stage>` after
`model=<rel>`, on the tuned rows and on the rows listed under
`missing_benchmarks:` (`qualificationSuffix`, `packages/cli/src/commands/bench.ts`). The
order is unchanged: tuned rows still sort by `gen_tps`, then by prompt tokens per
second, and the stage never takes part in the sort. The `vision=` continuation line
under a tuned row carries no flag of its own.

`qualificationFlag` passes through only the two stages that `/v1/models` acts on
(`experimental` is served only on an exact model pin, and `degraded` is demoted behind
healthy candidates); any other stage, or a rel with no stage, prints the unflagged line.
`benchCompare` (`packages/core/src/bench/compare.ts`) carries every stage on
`qualificationStage`, including a pinned `validated`, so the filtering to the two
flagged stages happens in the CLI, not in core.

The stage is the current one, not the stage at record time: a rel pinned
`experimental` after it was benched is flagged on its older rows, and lifting that pin
unflags them. The flag is a signal only. Which record is shown, the history filter, the
20-row tail, the compare order and the exit code are all unchanged, and no bench file is
rewritten.

These three views are local: they read this node's bench TSVs
(`llama-bench-profiles.tsv`, `llama-bench-history.tsv`, and for the vision rows
`bench-vision.tsv`) and this node's qualification overrides file. Unlike `bench preset` and `bench vision`, they never dispatch to
`--node`, so the stage they print is the one on the machine the command ran on.

### Reading bench show, history and compare output and arguments

Part of #522. `show`, `history` and `compare` (`packages/cli/src/commands/bench.ts`) are the
three read-only views over this node's bench TSVs. They share one dispatch and one target
resolver, and each takes its arguments positionally.

Passing `-h` or `--help` anywhere in the arguments of `show`, `history` or `compare` prints
the whole `llamactl bench` usage on stdout and exits 0. So do a bare `llamactl bench`,
`llamactl bench help`, `llamactl bench -h` and `llamactl bench --help`. An unknown
subcommand prints `Unknown bench subcommand: <subcommand>`, a blank line and that same
usage on stderr, and exits 1.

`llamactl bench show [target]` reads only its first argument, and that argument is the
target whatever it is: later arguments are ignored, and none of the three views has a
`--json`. The target defaults to `current` and goes through `resolveTarget`
(`packages/core/src/target.ts`). `current` resolves to `LOCAL_AI_SOURCE_MODEL`; the named
presets (`best`/`quality`, `vision`/`image`, `balanced`/`daily`, `fast`/`small`, `qwen` and
the `gemma` or `qwen` aliases) resolve to their rels; and any other value that ends in
`.gguf` or contains `/` is taken verbatim as the rel. Anything else is unresolvable, so the
command prints `Unknown model target: <target>` on stderr and exits 1 — which is why
`llamactl bench show --json` prints `Unknown model target: --json`.

On success `show` prints ten lines on stdout, in this order: `machine=`, `model=`, `mode=`,
`ctx=`, `build=`, `profile=`, `gen_tps=`, `prompt_tps=`, `updated_at=`, `launch_args=`. The
optional qualification line from the previous section can follow them. The record printed is
the latest tuned row from `findLatestProfile`, matching this machine's label, the rel, the
rel's default mode, its ctx and the current build; when there is none, the rel-only legacy
row from `findLegacyProfile` is used and printed with `machine=legacy` and mode, ctx and
build all `legacy`. `launch_args=` is recomputed from the profile by `serverProfileArgs`
(`packages/core/src/bench/launchArgs.ts`) rather than read from the file. When no record
exists at all, the command prints `No tuned launch profile recorded for <rel>` on stdout
(not stderr) and exits 1.

`llamactl bench history [target]` defaults the target to `all`, and `all` or an empty string
means no filter; any other value resolves through `resolveTarget` the same way `show`
resolves it, so an unknown one prints `Unknown model target: <target>` and exits 1. The rows
come from `llama-bench-history.tsv` through `readBenchHistory`
(`packages/core/src/bench/store.ts`). A current row prints as
`<updated_at> | <machine> | model=<rel> | mode=<mode> | ctx=<ctx> | build=<build> | profile=<profile> | gen_tps=<gen_tps> | prompt_tps=<prompt_tps> | launch_args=<launch_args>`
and a legacy row prints as
`<updated_at> | legacy | model=<rel> | profile=<profile> | gen_tps=<gen_tps> | prompt_tps=<prompt_tps> | launch_args=<launch_args>`.
Here `launch_args` is the stored column, not a recomputed one. Both kinds are merged and
sorted by comparing their `updated_at` strings with `localeCompare`, and the last 20 print
oldest first. A file with no rows at all prints `No benchmark history recorded yet` on
stdout and exits 1, while a filter that matches no row while the file does hold rows prints
nothing and exits 0.

`llamactl bench compare [class] [scope]` defaults both arguments to `all`, and both are
plain filters, not validated catalog names. `benchCompare` (`packages/core/src/bench/compare.ts`)
builds one row per `listCatalog("all")` entry whose class and scope match, so an unknown
class or scope prints only the `class=<class> scope=<scope>` header and exits 0 —
`llamactl bench compare --json` prints `class=--json scope=all`. When rows match but none of
them has a tuned record (`hasAnyTunedRecord`), the command prints
`No tuned launch profiles recorded yet` on stdout, with no header, and exits 1. Otherwise the
header comes first, then the tuned rows sorted by gen tokens per second and then by prompt
tokens per second, both descending.

Each tuned row is
`<label> class=<class> scope=<scope> gen=<gen_tps> prompt=<prompt_tps> tuned=<profile> mode=<mode> ctx=<ctx> installed=<yes|no> model=<rel>`
with its columns padded, and it uses the `gen=`, `prompt=` and `tuned=` field names where
`show` and `history` use `gen_tps=` and `prompt_tps=`. `installed=<yes|no>` reports whether
`$LLAMA_CPP_MODELS/<rel>` exists. A row with a recorded vision bench is followed by a
`vision=` line carrying `load_ms=`, `encode_ms=`, `prompt_tps=`, `gen_tps=` and `updated=`.
A legacy-only match prints `mode=legacy ctx=legacy`. Rows with no tuned record follow a blank
line and `missing_benchmarks:`, printed without the gen, prompt or tuned fields.

### Reading `llamactl bench preset` output and refusals

Part of #522. `llamactl bench preset` (`packages/cli/src/commands/bench.ts`) takes
`[target] [auto|text|vision] [--json]`, sweeps three tuned llama-bench profiles against the
target, and records the winning profile as this node's tuned launch record.

The arguments go through `parseBenchRunArgs`, the same left-to-right parser `bench vision`
shares, so `-h` or `--help` prints the whole `llamactl bench` usage, `--json` selects JSON,
and any other `--` argument prints `Unknown flag: <flag>` — all exactly as the
"Reading `llamactl bench vision` output and refusals" section below describes; see it rather
than re-deriving the rules here. The first positional is the
target and defaults to `current`, resolved by `resolveTarget` (`packages/core/src/target.ts`).
The second positional is the mode and defaults to `auto`; a third positional is ignored. Any
other mode prints `Unknown bench mode: <mode>` on stderr and exits 1, before the
exclusive-group gate and before any `--node` dispatch.

In core, `benchPreset` (`packages/core/src/bench/runner.ts`) returns the first of these
errors, in this order: `Unknown bench target: <target>`; `Model file not found: <path>`;
`llama-bench binary not found: <bin>`, where `<bin>` is `llama-bench` under `$LLAMA_CPP_BIN` —
here the model file is checked before the binary, the reverse of `bench vision`; and
`Bench preset aborted` when the run's abort signal has already fired at the check before each
profile's spawn, which only the remote `benchPresetRun` path can produce because the local path
passes `benchPreset` no signal. The injected launch gate is then re-checked before every profile: a group peer
admitted mid-sweep refuses the later profiles, and a refused sweep writes no tuned record and
no history row even if earlier profiles succeeded. That in-sweep refusal comes back as a core
error, so it prints without the `bench preset: ` prefix and gains the `{"error": ...}` JSON
form under `--json`, while the CLI's own pre-gate refusal prints `bench preset: <refusal>` on
stderr even under `--json`. Last is `No successful benchmark profiles for <rel>`, which fires
only when all three profiles exit non-zero.

The three profiles run in order: `default`, `throughput` and `conservative`. Each is one
llama-bench process with `-m <model>`, `-pg 256,64`, `-r 1`, `-ngl 999`, the profile's
`benchProfileArgs` (`packages/core/src/bench/launchArgs.ts`: default `-fa 1 -b 2048 -ub 512`,
throughput `-fa 1 -b 4096 -ub 1024`, conservative `-fa 0 -b 1024 -ub 256`) and `-o jsonl`. Note that
the mode does not change the argv: it only labels and keys the record. With `auto` the mode comes
from `defaultModeForRel` (`packages/core/src/bench/mode.ts`): the Qwen3.5-27B lock to text,
then a local mmproj sibling means vision, then a catalog class of multimodal means vision,
otherwise text. `parseBenchJsonlStats` reads `gen_ts` from the first JSONL row with n_gen > 0
and `prompt_ts` from the first row with n_prompt > 0 and n_gen 0, and gives "-1" when a value
is missing.

The winner is picked on gen tokens per second: `gen_ts` is compared after being rounded to the
nearest integer, ties on gen_ts break on prompt_ts (also rounded), and the earlier profile
keeps an exact tie. Note that a profile that exits 0 with no parsable row still counts as a
success with `-1`, which means a sweep whose processes all exit 0 always writes a record.

Everything the sweep prints goes to the command's own stderr: a `-- profile=<profile> --`
header, the `$ <command>` line, every llama-bench stdout and stderr line, then either
`-- profile=<profile> gen_ts=<gen_ts> prompt_ts=<prompt_ts> --` or
`-- profile=<profile> failed (code=<n>) --`.

On success the text output prints three lines on stdout, in this order:
`Saved tuned launch profile for <rel>`,
`machine=<machine> mode=<mode> ctx=<ctx> build=<build>` and
`profile=<profile> gen_tps=<gen_ts> prompt_tps=<prompt_ts>`, and the command exits 0. When the
saved rel's routing stage (the catalog stage with qualification pin/applied overrides,
`catalogQualificationStages`) is `experimental` or `degraded`, a fourth line
`qualification=<stage>` follows, and `--json` then also carries `qualificationStage`.
The stage is read from the catalog and overrides file of the machine running the CLI, even
with `--node`, and it is a signal only: an experimental rel is served only on an exact model
pin, and a degraded one is ranked behind healthy routes. Note
that the text labels read `gen_tps` and `prompt_tps` while the values are the `gen_ts` and
`prompt_ts` fields. `--json` prints the whole result instead, including `bestProfile` and
`attempts` — the per-profile profile, gen_ts, prompt_ts, code and success. Errors print on
stderr as text, or as `{"error": ...}` on stdout under `--json`, and both exit 1.

`writeBenchProfile` (`packages/core/src/bench/runner.ts`) upserts `llama-bench-profiles.tsv`
under `$LOCAL_AI_RUNTIME_DIR` (the path comes from `benchProfileFile` in
`packages/core/src/bench/store.ts`), keyed by machine, rel, mode, ctx and build, with nine columns:
machine, rel, mode, ctx, build, profile, gen_ts, prompt_ts and updated_at. ctx is part of the
key, unlike `bench-vision.tsv`, so a re-run at another ctx adds a row rather than updating
one. The writer always also appends a ten-column row to `llama-bench-history.tsv` ending in
the winner's `serverProfileArgs` server flags, which is what `bench history` lists.

With `--node` on a non-local node, the CLI subscribes to the agent's `benchPresetRun`
procedure (`packages/remote/src/router.ts`) instead of running core in this process, and
`auto` is not sent: mode is omitted from the input and the agent defaults it there. The agent
runs the same gate, passes its signal and the gate to `benchPreset`, throws any refusal or
core error as a stream error, and emits `done-preset` with the result when it succeeds. The
CLI turns any throw into one line, `bench preset: remote call to '<node>' failed: <message>`
on stderr, and exits 1 with no JSON even under `--json`.

### Reading `llamactl bench vision` output and refusals

Part of #522. `llamactl bench vision` (`packages/cli/src/commands/bench.ts`) takes
`[target] [--json]`, spawns `llama-mtmd-cli` once against the target's multimodal projector,
and records what that pass cost on the node that ran it.

The arguments are parsed by `parseBenchRunArgs`, which `bench preset` shares, in one
left-to-right pass. `--json` selects JSON, `-h` or `--help` prints the whole `llamactl bench`
usage on stdout and exits 0, and any other argument that starts with `--` prints
`Unknown flag: <flag>` on stderr and exits 1. The pass returns on whichever of those two it
reaches first, so the left-to-right scan stops at the first `-h` or `--help` (exit 0) or an
unknown `--` flag (exit 1): `bench vision -h --bogus` prints the usage and
`bench vision --bogus -h` prints `Unknown flag: --bogus`. A flag is only recognised with the
`--` prefix, so a single-dash argument other than `-h` is positional, and only the first
positional is the target; later positionals are ignored. The target defaults to `current` and
resolves through `resolveTarget` (`packages/core/src/target.ts`), the resolver `bench show`
uses, so the named presets and any rel ending in `.gguf` or containing `/` are accepted and
anything else is unresolvable.

In core, `benchVision` (`packages/core/src/bench/runner.ts`) returns the first of these
errors, in this order: `Unknown bench target: <target>` — the wording
differs from `bench show`, which reports `Unknown model target` with the target appended —
`llama-mtmd-cli binary not found: <bin>`, where `<bin>` is `llama-mtmd-cli` under
`$LLAMA_CPP_BIN`; `Model file not found: <path>`, where `<path>` is the rel under
`$LLAMA_CPP_MODELS`; `Invalid rel: <rel>` for a resolved rel with no `/` in it, which only a
bare `.gguf` name can produce because `resolveTarget` passes a name through verbatim only when
it ends in `.gguf` and every preset rel contains a `/`;
`No mmproj sibling found for <rel>; vision bench requires a multimodal projector`;
`<name> is set in the environment; llama-mtmd-cli would take its model from it
instead of <rel>, the rel the #517 exclusive residency-group gate checks`, where
`<name>` is the first of `LLAMA_ARG_MODEL_URL`, `LLAMA_ARG_HF_REPO` and
`LLAMA_ARG_DOCKER_REPO` set to a non-empty value in the environment
`llama-mtmd-cli` inherits (llama.cpp reads them when `-mu`, `-hf` and `-dr` are
missing from argv, and they would replace or re-download the `-m` artifact). The
value is never echoed, and this refusal writes nothing, not even the reference
image, and spawns no process. `LLAMA_ARG_MODEL` is not checked because argv `-m`
overrides it; projector-source variables such as `LLAMA_ARG_MMPROJ_URL` are out
of scope because they do not change the gated rel; and `bench preset` is not
affected because `llama-bench` reads no `LLAMA_ARG_*` variables;
`LOCAL_AI_BENCH_IMAGE=<path>: file not found`; `Bench vision aborted` when the run's abort
signal has already fired before the spawn, which only the remote `benchVisionRun` path can
produce because the local path passes `benchVision` no signal; `llama-mtmd-cli failed (code=<n>)` followed by
the last 20 lines of the CLI's stderr; and `Failed to parse timing from llama-mtmd-cli output`
when the prompt or the gen tokens-per-second value is missing from that stderr. For the
projector error, `findLocalMmproj` (`packages/core/src/mmproj.ts`) walks the directory of the
rel and returns the first entry, in directory order, whose lowercased name ends in `.gguf`
and contains `mmproj`: `Foo-mmproj.Q6_K.gguf` matches, `mmproj.bin` does not.
Without `--json` the text error prints on stderr, `{"error": ...}` prints on stdout under
`--json`, and both exit 1.

The gate runs before any of those checks. `runVision` consults `benchLaunchRefusal`
(`packages/cli/src/commands/bench.ts`) first, so an occupied residency group prints
`bench vision: residency lifecycle refused <rel> downloaded -> loading: ExclusiveGroupOccupied: ...`
on stderr and exits 1 without spawning `llama-mtmd-cli`, and the exclusive-group refusal
prints on stderr even under `--json`: on the local path it is the one refusal that never gains a
JSON form, since every core error above does. The `Unknown flag: <flag>` argument error also
prints on stderr under `--json`, and remote failures, covered below, never gain a JSON form
either. The gate itself — which rows occupy a group, and the full refusal text — is in
[dynamic-residency.md](dynamic-residency.md#direct-modelhost-start-and-stop).

The run is one `llama-mtmd-cli` invocation: `-m <model>`, `--mmproj <mmproj>`,
`--image <image>`, `-p` with the fixed prompt `Describe the image in one sentence.`, `-n 32`,
`-ngl 999` and `--no-warmup`. The `$ <command>` line and every line the CLI writes, on its
stdout or its stderr, are forwarded to the command's own stderr as a transcript, but the timings
are parsed from the CLI's stderr alone: `parseMtmdCliStats` (`packages/core/src/bench/runner.ts`)
reads the captured stderr and never the CLI's stdout. `load_ms` and `image_encode_ms` read `0`
when no `load time =` or `image slice encoded in` line is present. `prompt_tps` is the first
tokens-per-second number on a `prompt eval time =` line, and `gen_tps` is the first one on an
`eval time =` line that does not contain `prompt`, so a `prompt eval time =` line never supplies
the gen value. The image is `LOCAL_AI_BENCH_IMAGE` when that variable is set, and
then the file has to exist, which is the `LOCAL_AI_BENCH_IMAGE=<path>: file not found` error
above; otherwise it is a 1x1 PNG written once to `bench-assets/reference-1x1.png` under
`$LOCAL_AI_RUNTIME_DIR` and reused by every later run.

On success the text output prints three lines on stdout: `Saved vision bench record for <rel>`,
`machine=<machine> rel=<rel> ctx=<ctx> build=<build>` and
`load_ms=<load_ms> image_encode_ms=<image_encode_ms> prompt_tps=<prompt_tps> gen_tps=<gen_tps>`,
and the command exits 0. When the saved rel's routing stage (the catalog stage with
qualification pin/applied overrides, `catalogQualificationStages`) is `experimental` or
`degraded`, a fourth line `qualification=<stage>` follows. The stage is read from the catalog
and overrides file of the machine running the CLI, even with `--node`, and it is a signal
only: an experimental rel is served only on an exact model pin, and a degraded one is ranked
behind healthy routes. `--json` prints the whole result instead. The result carries those four
timings plus the JSON keys `mmproj` and `image`, so the projector and the image the run
actually used are readable without re-deriving them. When the stage is `experimental` or
`degraded`, the JSON also gains `qualificationStage`.

`writeBenchVision` (`packages/core/src/bench/runner.ts`) upserts one row into
`bench-vision.tsv` under `$LOCAL_AI_RUNTIME_DIR` (`benchVisionFile`,
`packages/core/src/bench/store.ts`), keyed by machine, rel and build: a matching row is dropped
and the new one appended, so ctx is not part of it and a re-run at another ctx updates the same
row rather than adding one. The columns, in file order, are machine, rel, ctx, build, load_ms,
image_encode_ms, prompt_tps, gen_tps and updated_at. Unlike the tuned-profile writer, the
vision writer touches no history log: there is no `llama-bench-history.tsv` row for a vision
run, so `bench history` never lists one.

The `vision=` continuation line in `bench compare` reads that same file. `benchCompare`
(`packages/core/src/bench/compare.ts`) looks the row up with `findLatestVision`
(`packages/core/src/bench/store.ts`) under this machine, the row's rel and the current build —
the same key the upsert uses — so a record from an older build does not show in bench compare
after a rebuild: rebuilding llama.cpp silences the `vision=` line until `bench vision` runs
again on the new build.

With `--node` pointing at a non-local node, `runVision` subscribes to the agent's
`benchVisionRun` procedure (`packages/remote/src/router.ts`) instead of running core in this
process. The agent runs the same gate and the same `benchVision`, throws any refusal or core
error as a stream error, and emits `done-vision` with the result when it succeeds; the agent's
transcript still reaches your terminal through the same event forwarding. The CLI turns any
throw into one line, `bench vision: remote call to '<node>' failed: <message>` on stderr, and
remote failures (refusal or core error) print on stderr and exit 1 with no JSON even under
`--json`: the JSON form is built from a returned result, which a stream error never is.

### Reading the qualification flag in candidate test and workload.list

`llamactl candidate test <hf-repo> [gguf-file] [profile]` ends its human summary with a
`compare:` table. Each tuned row appends ` qualification=<stage>` after `model=<rel>`, but
only when that rel's stage is `experimental` or `degraded` (`formatCandidateCompareTable`,
`packages/cli/src/commands/candidate.ts`). The suffix comes from the same `qualificationSuffix`
that `bench compare` uses (`packages/cli/src/commands/bench.ts`), so both tables flag the same
two stages the same way. The table lists tuned rows only: the untuned rel rows that
`bench compare` prints under `missing_benchmarks:` are left out here, so they carry no flag.
The `vision=` continuation line under a tuned row carries no flag of its own. The `--help`
text describes the suffix.

`--json` prints the pipeline result unchanged. Its compare rows come from `benchCompare`
(`packages/core/src/bench/compare.ts`), filtered to the candidate's class, and they carry
every stage on `qualificationStage`, including a pinned `validated`, so the filtering to the
two flagged stages happens only in the human table. With `--node`, the target agent's
`candidateTestRun` subscription (`packages/remote/src/router.ts`) runs the pipeline and builds
the compare rows, so the stage is the one from that node's catalog and qualification overrides
file.

The human summary also flags the tested rel itself: `candidateSummaryStage` in
`packages/cli/src/commands/candidate.ts` reads `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`), and when the stage is `experimental` or `degraded` a
`qualification=<stage>` line follows `rel=<rel>`. This flags the candidate even when it has no
tuned compare row. It runs on the local node only: with `--node` the header carries no flag,
because the stages are node-local and the compare rows come from that node. `--json` is
unchanged, and a catalog or overrides read failure prints nothing.

The MCP tool `llamactl.workload.list` (`packages/mcp/src/tools/reads.ts`) returns `count` and
`workloads`: the ModelRun and ModelHost rows sorted by `name`. Each row passes through
`withQualificationStage` (`packages/mcp/src/tools/shared.ts`), using the
`catalogQualificationStages` map (`packages/core/src/workloadRuntime.ts`), which holds the
catalog row's stage, overlaid by the
`applied` rows and then by the `pin` rows. A row whose rel is `experimental` or `degraded`
gains `qualificationStage`. Every other row is returned as-is, so its JSON is byte-identical to
before. A ModelRun's rel is its target value. A ModelHost row is keyed by `hostedModels[0]`,
the first hosted rel, so a later hosted model never flags the row, and a host with no hosted
models has rel "" and is never flagged. The tool description says this too. An experimental
workload is served only on an exact model pin, and a degraded one is served but ranked behind
healthy routes.

The flag is a signal only: it never changes routing, the sorting, the exit code or any file. It
shows the current stage, not the stage at bench or apply time, so a rel pinned `experimental`
after its workload was created is flagged on the next call, and lifting the pin unflags it.
Coverage: `packages/cli/test/candidate-compare-qualification.test.ts` and
`packages/mcp/test/workload-list-qualification-tool.test.ts`.

### Reading `llamactl candidate test` output and refusals

Part of #522. `llamactl candidate test <hf-repo> [gguf-file] [profile] [--json]`
(`packages/cli/src/commands/candidate.ts`) is one pipeline, `candidateTest`
(`packages/core/src/candidateTest.ts`), in a fixed order: `pickCandidateFile` resolves the
file — a supplied `gguf-file` is used verbatim, otherwise the HF file list is filtered to
usable GGUF siblings and ranked by the machine profile `[profile]` overrides; then, when the
rel is in no catalog row, `addCurated` appends a custom row with scope `candidate`; then
`pullRepoFile` pulls the file plus its mmproj sibling; then the preset step; then the vision
step; then a `benchCompare` filtered to the class of the candidate row, or `all` when that row
is gone, whose tuned rows carry the flag described in
[Reading the qualification flag in candidate test and workload.list](#reading-the-qualification-flag-in-candidate-test-and-workloadlist).

The order is what keeps the row: the candidate row stays after a failed pull, because the add
happens before the pull and nothing takes it back afterwards, so the rel shows in
`catalog list`. Because the row has scope `candidate`, `llamactl uninstall <rel>` removes it
without `--force`: `packages/core/src/uninstall.ts` refuses only a non-candidate scope. The
add is skipped whenever a row already exists, so a re-run reports `curated_added=no`.

A summary prints only for a success result (`formatCandidateSummary`): `rel=<rel>`, then, on the
local node only, when that rel's routing stage is `experimental` or `degraded`,
`qualification=<stage>` (from `candidateSummaryStage`), then
`machine=<machine> mode=<mode> ctx=<ctx> build=<build>` — the tuned-profile key, from
`machineLabel`, `defaultModeForRel`, `ctxForModel` and `resolveBuildId` — then
`curated_added=yes|no`, then `pull_code=<code> wasMissing=<bool>`, where `mmproj=<file>` is
optional and shares that line only when the repo has a projector sibling. `pull_code` is
always 0 in a printed summary: a non-zero pull returns the error first, so the pull line never
carries a failing code. Then one of `preset: profile=<p> gen_tps=<g> prompt_tps=<p>` or
`preset skipped: <reason>`, then one of `vision: load_ms=` — followed by `encode_ms=`,
`prompt_tps=` and `gen_tps=` — or `vision skipped: <reason>`, then a blank line, `compare:`
and the compare table. Only the summary is written to stdout: the `hf download` and bench
subprocess output, including the `$ hf download ...` command line, is forwarded to stderr by
`forwardStream`, so `--json` output stays pipeable while that log scrolls past.

The preset step (`runPresetStep`) answers in this order: `llama-bench binary not found: <path>`
when `llama-bench` is not under `LLAMA_CPP_BIN`; then `Reusing tuned profile for <rel>
(mode=<mode> ctx=<ctx> build=<build>)` when a tuned record already covers
(machine, rel, mode, ctx, build); then the exclusive-group launch refusal text, when the
injected `launchRefusal` gate (#517) reports the rel's residency group occupied. The CLI
passes `benchLaunchRefusal` and the agent passes its own copy
(`packages/remote/src/router.ts`), both reading that node's residency store, so a refusal
never starts `llama-bench`. `LLAMA_CPP_AUTO_TUNE_ON_PULL` is not consulted: that knob gates
the auto-tune after a plain `llamactl pull`, and here the bench was asked for by name. A bench
that launches and fails is not a skip — a failed `benchPreset` ends the whole run with an
error, and no vision step, compare table or summary follows.

The vision step (`runVisionStep`) answers in this order:
`Not multimodal (class=<class|unknown>)`, where `<class>` is the candidate row's class and
`unknown` when it has none; then `llama-mtmd-cli binary not found: <path>`; then
`LLAMA_CPP_AUTO_BENCH_VISION=off`; then `No local mmproj sibling for <rel>`; then
`Reusing vision bench record for <rel>` when (machine, rel, build) is already benched; then
the same exclusive-group launch refusal. A freshly pulled rel often lands its projector before
the classifier knows it is multimodal, so a local mmproj counts as multimodal and wins even
when the catalog class is not multimodal. Unlike the preset step, a failed bench here never
ends the run: a vision failure becomes a `vision skipped:` reason and the run continues to the
compare table.

Three results end the run before any bench: `Unable to resolve a candidate file for <repo>`,
when no file was given and HF model-info is unreachable or leaves nothing eligible; an
`addCurated` refusal passed through verbatim, which is how the `llamactl catalog add` errors
reach the operator; and `Pull failed (code=<n>) for <rel>`, where `<n>` is the
`hf download` exit code. `runTest` prints each one as the bare message on stderr, or as
`{"error": ...}` on stdout when `--json` was given, and exits 1.

`parseCandidateTestArgs` scans left to right, so `--json` may sit anywhere and `-h`/`--help`
anywhere in the args prints the full `llamactl candidate` usage on stdout and exits 0 — unless
an unknown `--` flag seen earlier wins, because the first other argument starting with `--`
prints `Unknown flag: <arg>` on stderr and exits 1. Only a double dash opens a flag, so
single-dash arguments other than `-h` are positionals and `-x` is taken as the repo.
`candidate test` with no repo prints
`Usage: llamactl candidate test <hf-repo> [gguf-file] [profile] [--json]`
on stderr and exits 1 — that one line, not the parent usage block. Only the first three
positionals are read, as repo, file and profile, and positionals after the third are ignored.
The parent (`runCandidate`) sends `test` here; `llamactl candidate` with no subcommand prints
that same usage on stdout but exits 1, `help`/`-h`/`--help` exit 0, and any other word prints
`Unknown candidate subcommand: <sub>` on stderr, then a blank line and the usage, and exits 1.

On success `--json` prints the result unchanged on stdout with exit 0: the same fields the
summary shows, plus the two step objects with their `ran`, `reason` and `result` and the raw
compare rows; without it the summary prints, also with exit 0. An error keeps the stream
contract: `{"error": ...}` on stdout with exit 1 under `--json`, and without `--json` the
error goes to stderr.

The same pipeline runs on another node with `--node` through the `candidateTestRun`
subscription (`packages/remote/src/router.ts`), whose input is a non-empty `repo` plus an
optional `file` and `profile`, and which forwards the same pull and bench events for the CLI
to print on stderr. No error result ever comes back on that path: `candidateTestRun` throws on
an error result, so the subscription rejects and the CLI prints
`candidate test: remote call to '<node>' failed: <message>` on stderr and exits 1, even with
`--json`. There is no JSON error and no summary from a remote failure, and `<message>` is the
pipeline message named above. Nothing on the machine that ran the command changes: the row,
the pull and the bench records all land on the target node.

Coverage:
`packages/core/test/docs/dynamic-fleet-models/522-candidate-test-output-refusals.test.ts`
pins every literal above to `parseCandidateTestArgs`, `runTest`, `runCandidate`,
`formatCandidateSummary`, `candidateTest`, `runPresetStep`, `runVisionStep` and
`candidateTestRun`, and runs `candidateTest` hermetically with a stubbed `hf` runner and an
empty `LLAMA_CPP_BIN`.

### Reading the qualification flag in get workloads

Since #1126 (Part of #518), `llamactl get workloads` reads this node's routing stages
through `catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`): the catalog stage,
overlaid by `applied` and then `pin` qualification rows. With `--json`, a row whose rel is
`experimental` or `degraded` gains `qualificationStage` (`stageFlag`,
`packages/cli/src/commands/workload.ts`). Every other row has no key, so its JSON is
byte-identical to before.

A ModelRun is keyed by its manifest `spec.target.value`, so a Mismatch row is flagged by the rel
it should serve, not the one running. A ModelHost is keyed by `hostedModels[0]`, as in MCP
`llamactl.workload.list` (`packages/mcp/src/tools/reads.ts`), while its REL column still joins
every hosted rel.

Text output leaves the table header and columns unchanged. After the `warning:`, `note:` and
`unreachable:` trailers, `writeQualificationNotes` prints one line per flagged row in row order:
`qualification: <kind>/<name> is experimental (served only on an exact model pin)` or
`qualification: <kind>/<name> is degraded (served but ranked behind healthy routes)`. An empty
store prints only `No workloads registered.`

The stage comes from this node's catalog and overrides file, even for a row on another node.
`llamactl describe workload` carries the same flag (PR #1143, Part of #518), keyed the same way:
a ModelRun by `spec.target.value`, a ModelHost by `hostedModels[0]`. For an `experimental` or
`degraded` rel, text output prints one `Qualification: <stage> (<detail>)` line after the
`RestartPolicy:` and `IdleHold:` lines (`writeQualificationLine`), with the same detail text as
`get workloads`, and `--json` adds `qualificationStage` to the payload. Every other stage leaves
its output unchanged. Its stage is also read from this node's catalog and overrides file, even for
a workload on another node.

The flag is a signal only: in both commands it never changes routing, row order, the exit code
or any file. `get workloads --help` and `describe workload <name> --help` describe it; a bare `describe workload --help` reads `--help` as the workload name and is refused (see [Arguments and refusals for get workloads and describe workload](#arguments-and-refusals-for-get-workloads-and-describe-workload)).
Coverage: `packages/cli/test/workload-get-qualification.test.ts` and
`packages/cli/test/workload-describe-qualification.test.ts`.

### Arguments, output and refusals of server start

Part of #522. `llamactl server start <target> [--name <workload>] [--timeout=<s>] [--no-tuned] [--restart] [--json] [-- extra-args]` (`runStart` in `packages/cli/src/commands/server.ts`) writes a ModelRun manifest for one workload, starts llama-server for it, waits for `/health`, and records the pid. The start runs in the `serverStart` procedure (`packages/remote/src/router.ts`). It runs in process when the effective node (`--node`/`-n`, or the context's default node) is local, and on that node's agent otherwise.

`--node` (or `-n`), `--context` and `--cluster-config` are global flags. `extractGlobalFlags` in `packages/cli/src/dispatcher.ts` strips them before `runStart` reads argv, but its scan stops at the first `--`, so a global flag after `--` is forwarded to llama-server. A global flag with no value, such as a trailing `--node`, prints `--node requires a value` (named as typed, so `-n requires a value` for `-n`) on stderr and exits 1 before `server start` runs.

Flag refusals and help flags are handled left to right and the first one wins. Everything after the first `--` is forwarded to llama-server as extra args, flags included, so `-- --json` forwards `--json` instead of selecting JSON output. `--json`, `--no-tuned` and `--restart` are switches. The first positional argument is the target; without one the target is `current`. A second positional before `--` refuses with ``Extra positional args need to follow `--`: <args>`` and exits 1. The extra-positional refusal is checked only after the whole argv is read, so a later help flag or unknown flag takes precedence over it: `server start a b --help` prints the usage and exits 0. A single-dash argument other than `-h` counts as a positional, so `server start <rel> -c 4096` is refused that way; put engine flags after `--`.

`--timeout=<s>` sets the health wait in seconds; the default is 60. Its value is read with `Number.parseInt(value, 10)`, so `--timeout=2.5` waits 2 seconds. A value without a positive leading integer, such as `--timeout=0` or `--timeout=abc`, is ignored without a message, and the wait keeps its earlier value, 60 by default. Only the `=` form is read: `--timeout 30` refuses as `Unknown flag: --timeout`.

`--name <workload>` and `--name=<workload>` name the workload. A missing or empty value prints `server start: --name requires a value` and exits 1. The value after a spaced `--name` is taken as is, even when it starts with `--`; the name rules below still apply to it. The exception is a global flag: `extractGlobalFlags` has already removed `--node`, `-n`, `--context` or `--cluster-config` together with its value, so `server start r --name --node x` prints `server start: --name requires a value`. `-h` or `--help` prints the whole `llamactl server` usage on stdout and exits 0; after `--` it is forwarded instead. Any other argument starting with `--` prints `Unknown flag: <flag>` with no `server start:` prefix and exits 1.

Next, `modelSourceFlag` (`packages/cli/src/commands/_model-source-flags.ts`) scans the extra args. The first of `-m`, `--model`, `-mu`, `--model-url`, `-hf`, `-hfr`, `--hf-repo`, `-dr` and `--docker-repo` refuses the start. That includes the `--flag=value` spelling and `_` in place of `-` in a `--` flag, so `--hf_repo=x` is reported as `--hf-repo`. Only exact names match, so `--model-draft`, `-md` and `-hfd` stay legal. The message is `server start: extra args cannot carry <flag>; llama-server takes its model from <target> (<value>), the rel the #517 exclusive residency-group gate checks`. `<target>` is printed literally, `<value>` is the target given, and the command exits 1. Every refusal above goes to stderr before any manifest is written or any call is made.

Without `--name`, `resolveWorkloadName` (`packages/cli/src/commands/_workload-resolve.ts`) picks the workload. Locally, a single live workload wins, then a single known workload, so a bare `server start <target>` on a node with one workload reuses that workload and rewrites its manifest. Two or more live workloads refuse with `server start: multiple workloads live (<names>); pass --name <workload>`, and two or more known ones with `server start: multiple workloads on this node (<names>); pass --name <workload>`. Both exit 1. With no workload at all, it makes a new name, `imperative-<ms>`, from the current time in milliseconds. For a non-local node it never reuses a workload already assigned there: without `--name` it always makes a new `imperative-<ms>` name.

`buildStartManifest` then writes a ModelRun manifest through `workloadStore.saveWorkload`. `spec.node` is the effective node and `enabled` is `true`. The target kind is `rel` when the target contains `/` or ends in `.gguf`, and `alias` otherwise (`startTargetKind`). The extra args become `extraArgs`, `restartPolicy` is `Always` and `timeoutSeconds` is the health wait. The stored manifest's labels and annotations are kept.

The workload name, whether given with `--name` or picked as above, must match `^[a-z0-9][-a-z0-9]{0,62}$`: lowercase letters, digits and dashes, starting with a letter or digit, at most 63 characters. The health wait must be at most 600 seconds. `ModelRunSchema` (`packages/remote/src/workload/schema.ts`) checks both when the manifest is saved, and `server start` does not check them earlier. A value outside them gets no formatted refusal: the save throws a validation error that `runStart` does not catch, so the command stops with that uncaught error on stderr and a non-zero exit, before any call and with nothing saved. `--name Foo`, `--name a_b`, `--name --json` and `--timeout=601` all stop this way.

A valid manifest is written before the call, so it stays saved when the start fails, is refused or the call itself fails. When the node's agent runs with managed launch admission, `--restart` is not run: the procedure answers `ok: false` with `error` `ManagedRestartUnavailable`, which the command reports like any failed start, exiting 1.

The procedure's progress lines go to stderr in both output forms (`forwardEvent`). At launch they are `$ <command> <args>` and `launched pid=<pid>`. Every tenth health attempt prints `waiting ... attempt=<n> http=<code>`, with `http=n/a` when there was no HTTP code. The others are `retrying: <reason>`, `ready pid=<pid> endpoint=<url>`, `timeout pid=<pid>` and `exited code=<code>`, with `code=?` when there is none. On a local dispatch a failed call prints `server start: call to '<node>' failed: <message>`, where `<node>` is the `--node` value or `local`. For any other node it prints `server start: remote call to '<node>' failed: <message>`, where `<node>` reads empty (`''`) when the node comes from the context's default node. Both exit 1.

On success, text output is one stdout line, `llama-server up pid=<pid> endpoint=<url>`. The same line then carries ` tuned=<profile>` when a tuned profile was applied, ` (adopted)` when a healthy, unchanged engine was adopted instead of restarted, and ` (retried)` when the start was retried. For an experimental or degraded rel target, a `qualification=<stage>` line follows. A failed start prints its `error`, or `server failed to start` when it carries none, on stderr. `--json` prints the result object indented two spaces. It has `ok`, `pid`, `endpoint`, `advertisedEndpoint`, `tunedProfile` and `retried`, plus `error`, `preDispatchRefusal`, `refused` and `adopted` when set, and `qualificationStage` when the start succeeded for an experimental or degraded rel. The command exits 0 when `ok` is true and 1 otherwise, in both forms.

Coverage: `packages/cli/test/server-start-model-source-flags.test.ts`, `packages/cli/test/server-start-qualification.test.ts`, `packages/cli/test/server-residency-dispatch.test.ts` and `packages/cli/test/workload-resolve.test.ts`.

### Reading the qualification flag in server status

`llamactl server status` (Part of #518) reads the routing stage through
`catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`): the catalog stage,
then `applied` rows, then `pin` rows.

For an `experimental` or `degraded` running rel, text output prints `qualification=<stage>`
right after `rel=`, and `--json` adds `qualificationStage`. Every other stage, and no rel,
leave the output byte-identical.

The stage comes from this node's catalog and overrides file, even with `--node` pointing
at another node. The flag is a signal only: it never changes routing or the exit code.
MCP `llamactl.server.status` adds `qualificationStage` under the same rule, read from the
control plane's catalog and overrides file; every other stage, and no rel, leave its result
unchanged. Ops Chat `llamactl.server.status` adds `qualificationStage` under the same rule,
read from the router process's catalog and overrides file; every other stage, and no rel, leave
the result unchanged.
Coverage is `packages/cli/test/server-status-qualification.test.ts`,
`packages/mcp/test/server-status-qualification-tool.test.ts` and
`packages/remote/test/ops-chat-server-status-qualification.test.ts`.

### Arguments, output and refusals of server status

Part of #522. `llamactl server status [--name <workload>] [--json]` (`runStatus` in `packages/cli/src/commands/server.ts`) reports whether llama-server answers for one workload and which pid llamactl tracks for it. The probe is `serverStatus` in `packages/core/src/server.ts`. A local dispatch calls it in process. The CLI instead calls the agent's `serverStatus` procedure (`packages/remote/src/router.ts`) when the effective node (`--node`/`-n`, or the context's default node) is not local. It starts and stops nothing. The only files it removes are a recorded pid proven gone or recycled, and a stale state file from an earlier launch.

`--node` (or `-n`), `--context` and `--cluster-config` are global flags. `extractGlobalFlags` in `packages/cli/src/dispatcher.ts` strips them before `runStatus` reads argv. The argv is read left to right and the first error wins. `--json` selects JSON output. `--name <workload>` and `--name=<workload>` name the workload. A missing or empty value prints `server status: --name requires a value` and exits 1. The value after a spaced `--name` is taken as is, so `--name --json` names a workload called `--json`. `-h` or `--help` prints the whole `llamactl server` usage on stdout and exits 0, but only when no earlier argument was refused. Any other argument starting with `--`, a bare `--` included, prints `Unknown flag: <flag>` with no `server status:` prefix and exits 1. Any other argument prints `Unexpected argument '<arg>'; use --name <workload>` and exits 1. That covers a single-dash argument such as `-x` and a workload name given without `--name`. Every refusal goes to stderr before any probe or remote call.

Without `--name`, `resolveWorkloadName` (`packages/cli/src/commands/_workload-resolve.ts`) picks the workload. Locally, a single live workload wins, then a single known workload. For a remote node, it reads this machine's manifest store and picks the single workload whose `spec.node` is that node. When it cannot pick one, it prints `server status: <message>` on stderr and exits 1 before any probe. `<message>` is one of `no live workloads; pass --name <workload>`, `multiple workloads live (<names>); pass --name <workload>`, `multiple workloads on this node (<names>); pass --name <workload>`, or, for a remote node, `no workloads assigned to node <node>; pass --name <workload>`. A failed remote call prints `server status: remote call to '<node>' failed: <message>` on stderr and exits 1. `<node>` is the `--node` value and reads empty (`''`) when the node comes from the context's default node.

Text output is one `key=value` line per field, in this order:

- `state=up` or `state=down`;
- `endpoint=<url>`;
- `advertised=<url>` only when the advertised endpoint differs from `endpoint`;
- `pid=<pid>` or `pid=none`;
- `http=<code>` or `http=unreachable`;
- `rel=<rel>` only when the status carries a rel, followed by the `qualification=<stage>` line described above;
- last, `foreign=port held by pid <pid|unknown> — not the recorded server (llamactl owns no route)` when a process llamactl did not record answers for the workload.

Text output has no identity line. When the recorded pid cannot be verified it reads `pid=none`, only `--json` shows `"identityUnknown": true`, and such a server may still be resident.

`--json` prints the status object indented two spaces. The object has `state`, `endpoint`, `advertisedEndpoint`, `pid`, `health` (`httpCode`, `reachable`), `listenerPid`, `foreign` and `identityUnknown`. It also has the state-file fields `rel`, `extraArgs`, `startedAt`, `host`, `port`, `binary` and `tunedProfile`, plus `qualificationStage` for a flagged rel.

The probe asks one endpoint. A state file whose pid matches the tracked live pid names the endpoint of the running server. Otherwise the probe uses the ModelRun's `spec.endpoint`, and the node default `LLAMA_CPP_HOST`/`LLAMA_CPP_PORT` when the manifest sets none, so another engine on the default port does not answer for a workload bound elsewhere. A local dispatch reads `spec.endpoint` from this machine's manifest store. A remote call sends it as the optional `endpoint` input of the agent's `serverStatus`. An agent given no `endpoint` reads its own manifest store, and an agent older than the input drops the key and probes as before. The web console refuses an `endpoint` input, so a console read cannot aim the probe at another host or port.

`state` is `up` when `/health` answers 200 or a verified pid is tracked, and `down` otherwise. The command exits 0 for `up` and 1 for `down`, in both forms. The `foreign` and `qualification` lines never change the exit code: the exit code follows `state` alone. A `foreign=` line can therefore appear with either exit code.

`llamactl server` with no subcommand prints the usage on stdout and exits 1. `help`, `-h` and `--help` print it and exit 0. Any other subcommand prints `Unknown server subcommand: <subcommand>`, a blank line and the usage, all on stderr, and exits 1.

Coverage: `packages/cli/test/server.test.ts`, `packages/cli/test/server-status-qualification.test.ts`, `packages/core/test/server.endpoint-status.test.ts` and `packages/remote/test/server-status-endpoint.test.ts`.

### Reading the qualification flag in keep-alive status

Part of #522. `llamactl keep-alive status [--json]` reports whether the keep-alive supervisor is running and prints its last state snapshot. The supervisor flag comes from #518, PR #1434. Locally the command reads `keepAliveStatus` in `packages/core/src/keepAlive.ts`. With a node selected it calls the agent's `keepAliveStatus` procedure. If that remote call fails, it prints `keep-alive status: remote call to '<node>' failed: <message>` on stderr and exits 1.

The stage source is `statusStageFlag` in `packages/cli/src/commands/keepAlive.ts`, which looks up the snapshot's `model` value, not `target`, in `catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`). That map is the catalog stage, overlaid with qualification `applied` rows and then `pin` rows. The lookup uses the catalog and overrides file of the machine that runs the CLI, even when the status is read from another node. Only `experimental` and `degraded` are flagged.

In text form, the first line is `keep-alive: running (pid=<pid>)` or `keep-alive: stopped`. Then one line per snapshot field, in the form `key=value`, indented two spaces. For a flagged rel, a `qualification=experimental` or `qualification=degraded` line, also indented two spaces, is printed right after the `model=` line.

With `--json`, the status object carries `running`, `pid`, `verdict` and `state`. It adds `qualificationStage` only for a flagged rel, and leaves the original keys unchanged.

Output stays byte-identical in both forms in these cases: any other stage (unstaged or `validated`), a `model` of `pending` or `unknown`, a snapshot with no model line, and no state file.

The command exits 0 when the supervisor is running and 1 when it is stopped, in both forms. `-h` or `--help` prints usage and exits 0. Any other `--` flag prints `Unknown flag: <flag>` and exits 1. Positional arguments are ignored.

The flag is a signal only: `experimental` is served only on an exact model pin, and `degraded` routes are ranked behind healthy routes. The flag never changes the supervisor, routing or the exit code.

Coverage: `packages/cli/test/keep-alive-status-qualification.test.ts` and `packages/cli/test/keep-alive-cli.test.ts`.

### Arguments, output and refusals of embersynth promote-private

Part of #522. `llamactl embersynth promote-private <rel> [--path <file>]` (`runPromotePrivate`,
`packages/cli/src/commands/embersynth.ts`) checks that a rel is routable under the
`fusion-private-first` synthetic model. It is read-only: it writes neither `embersynth.yaml` nor
the kubeconfig, and it changes no catalog, override or promotion row. `--path` defaults to
`defaultEmbersynthConfigPath` (`packages/remote/src/config/embersynth.ts`), which is
`LLAMACTL_EMBERSYNTH_CONFIG` when set, otherwise `embersynth.yaml` under `DEV_STORAGE` or
`~/.llamactl`.

The first argument after `promote-private` is the rel. A missing first argument, or one that
starts with `--`, refuses with `embersynth promote-private: <rel> is required`, then a blank line
and the usage, on stderr, and exits 1, so `llamactl embersynth promote-private --help` exits 1.
Only the `--` prefix is checked, so `-h` as the first argument is taken as the rel. After the rel,
`--path <file>` sets the file. `--path` with no value or an empty value refuses with
`--path requires a value` and exits 1. `-h` or `--help` after the rel prints the usage on stdout
and exits 0 before any other check, even for an experimental rel. Every other token is ignored,
including a second positional, `--json` and `--path=<file>`, so `--path=<file>` leaves the default
path in effect. `--node` is a global flag that `extractGlobalFlags`
(`packages/cli/src/dispatcher.ts`) removes before the command runs, and the command has no remote
path, so it always reads this machine's files.

Every refusal goes to stderr and exits 1, in this order:

1. the missing-rel refusal (`embersynth promote-private: <rel> is required`) and the `--path`
   value refusal (`--path requires a value`) above;
2. `embersynth promote-private: model '<rel>' is experimental (#518): experimental models are served only on an exact model pin and never under fusion-private-first`. The stage check runs before the YAML is read, so an experimental rel is refused even when the file does not exist.
3. ``<path> does not exist. Run `llamactl embersynth init` first.``
4. ``private-first profile not found in <path>. Run `llamactl embersynth sync` to seed defaults.``
5. ``private-first profile is missing the "private" preferred tag. Edit <path> or re-seed with `sync`.``
6. ``no agent nodes registered. Run `llamactl agent init` on a host, then `llamactl node add` to register.``
7. ``no nodes in <path> carry the "private" tag. Re-run `llamactl embersynth sync` — agent nodes are tagged private by default.``

The agent-node check reads the kubeconfig through `loadConfig`
(`packages/core/src/config/kubeconfig.ts`), which is `LLAMACTL_CONFIG` or `config` under the same
home. It counts the current context's cluster nodes whose `resolveNodeKind`
(`packages/core/src/config/schema.ts`) is `agent`. With no kubeconfig file `loadConfig` returns
`freshConfig`, whose cluster holds the `local` node, an agent, so that refusal fires only when a
kubeconfig exists and its current cluster has no agent node.

On success the command prints to stdout and exits 0:

```text
model '<rel>' is routable under fusion-private-first.
  private-first profile: <label> (<tags>)
  eligible private-tagged nodes (<n>):
    - <id> → <endpoint>
  request the model via: POST /v1/chat/completions { "model": "fusion-private-first", ... }
  embersynth routes to a private-tagged node first; falls back to others only when no private node is healthy.
```

`<tags>` is the profile's preferred tags joined by commas. The listed nodes are the
`embersynth.yaml` nodes whose tags include `private`, one line each, not the kubeconfig agents.
The list is not filtered by rel: the command never checks that a listed node serves `<rel>`, or
that `<rel>` is in the catalog or on disk, so a rel with no stage passes every check. A degraded
rel adds the final `qualification=degraded` line described in Qualification and promotion.

`embersynthQualificationStages` returns an empty map when `catalogQualificationStages` throws, so
when the stage map cannot be built neither the experimental refusal nor the degraded line applies,
and an experimental rel is reported routable.

Coverage is `packages/cli/test/embersynth-cli.test.ts`.

### Arguments, output and refusals of embersynth init, sync and show

Part of #522. `llamactl embersynth init [--path <file>]`,
`llamactl embersynth sync [--path <file>]` and `llamactl embersynth show [--path <file>]`
(`packages/cli/src/commands/embersynth.ts`) share one argument parser, `parseCommonOpts`. `--path`
chooses the embersynth YAML; it defaults to `defaultEmbersynthConfigPath`
(`packages/remote/src/config/embersynth.ts`). `--path` with no value or an empty value refuses
with `--path requires a value` and exits 1. `--path` takes the next token as its value even when
it starts with `--`, so `--path --help` uses a file named `--help` in the current directory, and
`init` and `sync` write it. `-h` or `--help` prints the usage on stdout and exits 0 before any
file is read or written. Every other token is ignored, including positionals, `--json` and
`--path=<file>`, so `llamactl embersynth sync --path=<file>` rewrites the default file, not
`<file>`.

Top-level dispatch runs before the parser: no subcommand, `--help` or `-h` prints the usage on
stdout and exits 0. Any other unknown subcommand, `help` included, prints
`unknown embersynth subcommand: <subcommand>`, a blank line and the usage on stderr and exits 1,
so `llamactl embersynth help` exits 1.

`init` refuses an existing file first: it prints
``<path> already exists. Use `llamactl embersynth sync` to refresh nodes while preserving profiles.``
on stderr and exits 1, writing nothing. Otherwise it generates the config, creating parent
directories as needed, saves it, and prints to stdout `wrote <path>`, then the indented lines
`nodes: <n>`, `profiles: <n>` and `synthetic models: <ids>` — the synthetic model ids joined by
", ", or `(none)` when there are none — and a final line telling you to start embersynth with
`--config <path>`.

`sync` never refuses a missing file: it writes a new one with the default profiles and still
prints `profiles: <n> (preserved)`. Its output is `synced <path>`, then the indented lines
`nodes: <n>` and `profiles: <n> (preserved)`. `sync` keeps `profiles:` only when the file's list
is non-empty, `syntheticModels:` only when its map is non-empty, and `server:` and `policy:` when
present. The `nodes:` block is regenerated whole, so hand edits to nodes are lost. This limits the
promote-private "seed defaults" and "re-seed with `sync`" hints: a non-empty list is kept as it is,
so `sync` never adds a missing `private-first` profile to a non-empty `profiles:` list, and never
adds the `private` preferred tag to a kept `private-first` profile. The fix is to edit the file by
hand, or to empty `profiles:` and sync again.

Node generation lives in `generateEmbersynthConfig` and `collectAgentEmbersynthNodes`
(`packages/remote/src/config/embersynth.ts`). It makes one `agent-<name>` node per agent node of
the current context's cluster, tagged llamactl, agent, local and private, and skips the
`inproc://local` endpoint (`LOCAL_NODE_ENDPOINT` in `packages/core/src/config/schema.ts`), a
context with no user, and a user whose token does not resolve. It then makes one `provider-<name>`
node per sirius provider with a non-empty baseUrl, tagged cloud and the provider's kind, so a
kubeconfig whose only agent is the fresh `local` node gets no agent node, and re-running `sync`
never clears the promote-private refusal about no `private`-tagged node. `init` and `sync` add the
final `qualification=degraded` line described in Qualification and promotion after the summary.

`show` refuses a missing file, printing
``<path> does not exist. Run `llamactl embersynth init` first.`` on stderr and exiting 1.
Otherwise `show` prints the parsed config as two-space-indented JSON, not the YAML text, with
schema defaults filled in.

`--node` (or `-n`) is a global flag that `extractGlobalFlags` (`packages/cli/src/dispatcher.ts`)
removes before the command runs, and there is no remote path, so `init`, `sync` and `show` always
read and write this machine's files: the kubeconfig, the sirius providers, the local bench history
and the YAML. `--context` and `--cluster-config` are also removed and ignored: generation calls
`loadConfig()` with no path and uses the kubeconfig's `currentContext`.

Coverage is `packages/cli/test/embersynth-cli.test.ts`.

### Arguments, output and refusals of embersynth connect

Part of #522. `llamactl embersynth connect <url> [--name <n>] [--api-key-ref <ref>]`
(`packages/cli/src/commands/embersynth.ts`, `runConnect` and `parseConnectFlags`) registers an
embersynth gateway as a node in this machine's kubeconfig. It is the only embersynth subcommand
that writes the kubeconfig, and it never reads or writes embersynth.yaml.

The first argument is the URL. argv[0] is the URL, and a missing first argument, or one starting
with `--`, prints `embersynth connect: base URL is required`, a blank line and the usage on stderr
and exits 1, so `llamactl embersynth connect --help` exits 1. The check only rejects the `--`
prefix, and only the `--` prefix is checked, so `-h` in the URL position is taken as the URL.

The remaining flags are scanned by `parseConnectFlags` from index 1. `--name` defaults to
`embersynth`. `--name` with no value or an empty value refuses with `--name requires a value` and
exits 1. `--name` takes the next token even when it starts with `--`. `--api-key-ref` with no
value, or with an empty one, is silently dropped, so no `apiKeyRef` is written. `-h` or `--help`
after the URL prints the usage on stdout and exits 0 before anything is written; the parser is
strict: every other token, including a second positional, `--json`, `--path` and `--name=<n>`,
prints `unknown flag: <arg>` (lowercase), a blank line and the usage on stderr and exits 1, and
the scan goes left to right and the first refusal or help wins.

`-n` is the global node flag that `extractGlobalFlags` (`packages/cli/src/dispatcher.ts`) removes,
so `-n <name>` does not set the gateway name; use `--name`. `--node`, `--context` and
`--cluster-config` are removed and ignored, and the write always goes to `defaultConfigPath()`
(`LLAMACTL_CONFIG`, else `config` under the llamactl home) and the kubeconfig's own
`currentContext` (`packages/core/src/config/kubeconfig.ts`).

The URL is normalised: one trailing `/` is stripped and `/v1` is appended unless the URL already
ends with `/v1`; nothing probes the URL or checks that the embersynth YAML exists. Inside the
config lock, the node is written to the current context's cluster as `kind: gateway` with
`endpoint` empty and `cloud: { provider: embersynth, baseUrl, apiKeyRef? }`. `upsertNode` drops a
node of the same name in that cluster first, so a node of the same name in that cluster is replaced
whatever its kind (removed and re-appended), so `--name local` replaces the local agent node, and
with no kubeconfig file it starts from `freshConfig` and creates the file. The write goes through
`saveConfig` in `packages/core/src/config/kubeconfig.ts`, which runs `ConfigSchema.parse` before
the atomic write; that schema's `CloudBindingSchema` has `baseUrl: z.url()` in
`packages/core/src/config/schema.ts`. The order matters: the save validates the whole config
first, so a `baseUrl` that fails the schema's URL check (as `-h` does) throws before anything is
written, and the uncaught error exits the CLI non-zero: the throw escapes `main` in
`packages/cli/src/bin.ts`.

On success it prints two lines and returns exit 0, with the write done before either line prints:

```text
registered embersynth gateway as node '<name>' → <baseUrl>
  synthetic models from `<path>` will appear as <name>.fusion-<profile>.
```

`<path>` is `defaultEmbersynthConfigPath` (`packages/remote/src/config/embersynth.ts`), not a
`--path` value. The real virtual node names are `<name>.<id>` — a `syntheticModels` key
`fusion-auto` becomes `embersynth.fusion-auto`: the virtual nodes are made at read time by
`synthesizeEmbersynthNodes` (`packages/remote/src/config/provider-nodes.ts`), one `<name>.<id>`
node per key of that YAML's `syntheticModels`, so with no YAML or an empty map the gateway gets
none.

Coverage is `packages/cli/test/embersynth-cli.test.ts`.

### Demotion

The optional `demotion` block on the promotion policy carries the floors
that open the entry path into `degraded`
(`packages/core/src/qualification/demotion.ts`). `minEvaluatedTasks` is
the shared evidence gate; every other key is an optional floor, so a
policy checks only the floors it configures. No demotion defaults ship.

| key                           | comparison               |
| ----------------------------- | ------------------------ |
| `minEvaluatedTasks`           | evidence gate, inclusive |
| `minFirstAttemptSuccess`      | demote below             |
| `minRepairSuccess`            | demote below             |
| `minToolCallCorrectness`      | demote below             |
| `minStructuredOutputValidity` | demote below             |
| `maxRegression`               | demote above             |
| `minImprovement`              | demote below             |
| `minMemoryStability`          | demote below             |
| `minRuntimeReliability`       | demote below             |

`proposeDemotion` applies the first matching check, in source order:
`frozen`, `pinned`, `already-degraded`, `not-demotable`,
`no-thresholds`, `insufficient-evidence`, `within-tolerance`. A `freeze`
or `pin` override blocks demotion just as it blocks promotion (freeze
wins). A declared `degraded` stage is already demoted
(`already-degraded`); a declared `experimental` stage never reached a
demotable rung (`not-demotable`). A missing `demotion` block, or one with
only `minEvaluatedTasks` and no floor, reports `no-thresholds`; evidence
below `minEvaluatedTasks`, or a configured floor whose metric is absent
or non-finite, reports `insufficient-evidence`; otherwise, if no
configured floor is breached, `within-tolerance`.

Breach comparisons are strict: value above `maxRegression`, or value
below a min floor — a metric sitting exactly on its floor stays within
tolerance. Breaches report in `PROMOTION_METRICS` order and a demotion
proposal moves the rel from `candidate`, `validated` or `production` to
`degraded`.

`evaluateQualification` runs the demotion path before promotion: a
demotable stage past a floor returns a demotion, and everything else
falls through to the untouched `proposePromotion` decision.
`applyQualification` gates either decision kind through the same
`autoApply` flag (default off): a `none` decision is `skipped`,
`autoApply` without an injected writer stays `proposed`, and only
`autoApply` with a writer applies. `health` stays the runtime overlay in
`effectiveStage` and never triggers a persisted demotion here.

Effective status at this commit: `llamactl qualification status` and `list`
call `effectiveStage` (see Overrides). `llamactl qualification propose` is
the read-only consumer of `evaluateQualification` and `applyQualification`,
and `llamactl qualification apply <rel> --evidence <file> --policy <file>
[--author <name>]` is the writer consumer: with `autoApply: true` it records
the transition through `writeAppliedStage`, and `llamactl qualification
unapply <rel>` removes the row (see Overrides). `proposePromotion`,
`applyPromotion` and `proposeDemotion` remain library-only; the remaining
apply-path surfaces — tRPC/MCP/ops-chat projection and scheduled triggers —
are pending DF-11 / #284. The overrides reader has one consumer: routing
applies its applied and pin rows (see Overrides).

`llamactl qualification propose <rel> --evidence <file> --policy <file>
[--json]` reads an evidence file and a policy file and reports a promotion,
a demotion or a refusal without writing anything. The evidence file is
validated by `parsePromotionEvidence` against the strict
`PromotionEvidenceSchema`, so unknown keys are refused and each metric
carries its threshold's bound (ratios in [0, 1], `improvement` in [-1, 1]),
which refuses percent-scaled evidence; the policy file is validated by
`PromotionPolicySchema`, which also refuses unknown top-level keys such as
an `autoapply` typo. The declared stage is the applied
stage, falling back to the catalog stage, then the pin stage, and an
unstaged rel is refused. The freeze, pin and applied rows come from the
shared overrides file. `applyQualification` is called without a writer, so
`autoApply: true` still reports `proposed` and nothing is written.

### Policy and evidence files

`llamactl qualification propose` and `llamactl qualification apply` both
take `--policy <file>` and `--evidence <file>`. The policy file is
validated by `PromotionPolicySchema`, the evidence file by
`parsePromotionEvidence` against `PromotionEvidenceSchema` (both
`packages/core/src/qualification/promotion.ts`). Both are read and
validated before any decision runs, and every failure — an unreadable
file, malformed JSON, a schema refusal — comes back as one line on
stderr under `qualification <verb>:`, never as a stack trace
(`parseProposeFile`, `packages/cli/src/commands/qualification.ts`).

The policy top level is strict: `thresholds` is required, `autoApply` is
an optional boolean defaulting to false, and `demotion` is optional (its
floors are the table under Demotion above). Anything else — an
`autoapply` typo, a missing `thresholds` — is refused with
`invalid policy file '<path>': <issues>`.

`thresholds` is keyed by the target rung, so `candidate`, `validated` or
`production`, and each value is a full `PromotionThresholdsSchema` set:
all nine keys are required there and unknown keys are refused.
`proposePromotion` reads the set for the rung that `nextStage` gives the
declared stage (`packages/core/src/qualification/stages.ts`), so an
`experimental` rel needs `thresholds.candidate`, a `candidate` rel needs
`thresholds.validated` and a `validated` rel needs
`thresholds.production`. A rel whose next rung has no key there prints
`none <rel>: no-thresholds`.

The `thresholds` object itself is the one part of the policy that is not
strict. A misspelled rung key such as `Candidate`, or a key that is not
a target at all (`experimental`, `degraded`), is dropped without an
error: the policy parses and the same rel still reads `no-thresholds`,
so check the rung names against the ladder.

The evidence file holds `evaluatedTasks` (a required non-negative
integer), an optional `evidenceRef`, and the eight metrics in
`PROMOTION_METRICS` order: `firstAttemptSuccess`, `repairSuccess`,
`toolCallCorrectness`, `structuredOutputValidity`, `regression`,
`improvement`, `memoryStability`, `runtimeReliability`. Ratios fall in
[0, 1] and `improvement` falls in [-1, 1], so percent-scaled numbers are
refused, and the schema is strict, so an unknown key is refused too —
both as `invalid evidence file '<path>': <issues>`. Every metric is
optional in the file, but a promotion needs all eight plus
`evaluatedTasks` >= `minEvaluatedTasks`; otherwise the decision is
`insufficient-evidence`.

`llamactl qualification evidence` prints a ready-to-use evidence file on
stdout, but only `--baseline-run-id` supplies `regression` and
`improvement`, so evidence built without a baseline always reads
`insufficient-evidence`.

Comparisons are strict in one direction only: a metric fails when it is
below its `min*` threshold, or when `regression` is above
`maxRegression`. A value exactly on a threshold passes.

The two files below are a worked example — a policy that opens the
`experimental` rung, and evidence that clears it:

```json
{
  "thresholds": {
    "candidate": {
      "minEvaluatedTasks": 50,
      "minFirstAttemptSuccess": 0.6,
      "minRepairSuccess": 0.5,
      "minToolCallCorrectness": 0.7,
      "minStructuredOutputValidity": 0.9,
      "maxRegression": 0.1,
      "minImprovement": 0.05,
      "minMemoryStability": 0.8,
      "minRuntimeReliability": 0.85
    }
  },
  "autoApply": false
}
```

```json
{
  "evaluatedTasks": 64,
  "evidenceRef": "matrix:<model>@<run>;baseline=<model>@<run>",
  "firstAttemptSuccess": 0.72,
  "repairSuccess": 0.61,
  "toolCallCorrectness": 0.83,
  "structuredOutputValidity": 0.97,
  "regression": 0.04,
  "improvement": 0.12,
  "memoryStability": 0.91,
  "runtimeReliability": 0.93
}
```

On an `experimental` rel, `llamactl qualification propose <rel>
--evidence evidence.json --policy policy.json` prints
`proposal <rel> experimental -> candidate` and then
`apply: proposed (nothing written; autoApply has no writer here)`,
because `propose` never injects a writer (see Demotion). The same two
files under `llamactl qualification apply` write the applied row only
when `autoApply` is true; with it off that verb reports
`apply: proposed (nothing written; policy autoApply is off)`.

## Overrides

Pin/freeze/applied override rows live in `qualification-overrides.tsv`
(`packages/core/src/qualification/overrides.ts`), keyed on
`(rel, action)`:

- `pin` freezes promotion while declaring the stage the model is held
  at — it requires a stage.
- `freeze` blocks promotion and must carry an empty stage.
- `applied` records the stage a gated promotion or demotion actually
  reached — it requires a stage like `pin`, and `llamactl qualification
apply` writes it through `writeAppliedStage`.

Columns: `rel`, `action`, `stage`, `author`, `reason`, `updated_at`.

Resolution order: `LOCAL_AI_QUALIFICATION_OVERRIDES_FILE`, otherwise
`qualification-overrides.tsv` under the runtime dir.

Writer semantics: a write replaces the `(rel, action)` row and drops
`#` comments and invalid rows present before the write. A delete
removes the file entirely when it empties.

Routing reads this one shared file. `catalogQualificationStages`
overlays the overrides in two passes: every `applied` row's stage
first, then every `pin` row's, over the catalog stage for its `rel`
(also for a rel the catalog never staged), so a pin wins over an
applied stage whatever the file order, and both change the stage the
route builders and `/v1/models` see. A `freeze` row has no routing
effect: it leaves the stage unchanged, and only the library-only
`proposePromotion` check (`frozen`) consults it. The OpenAI proxy's
`/v1/models` cache signature stats the same resolved file, so an edit
takes effect without a workload restart.

Operator surface (Part of #518): `llamactl qualification` writes these rows
through `writeQualificationOverride` and `deleteQualificationOverride`,
always to the file `qualificationOverridesFileFor` resolves — the same file
`catalogQualificationStages` and the `/v1/models` cache signature read.
`llamactl qualification pin <rel> <stage> --reason` writes a pin row;
`llamactl qualification unpin <rel>` removes it. `llamactl qualification
freeze <rel> --reason` writes a stageless freeze row; `llamactl
qualification unfreeze <rel>` removes it. `llamactl qualification apply
<rel> --evidence <file> --policy <file> [--author <name>]` evaluates the
evidence against the policy and records the transition as an `applied` row
through `writeAppliedStage`, gated by the policy's `autoApply`: without it
apply reports `proposed` and writes nothing, and a `none` decision is
`skipped`, also writing nothing; `llamactl qualification unapply <rel>`
removes the applied row. `llamactl qualification status <rel>` prints the
effective, catalog, pin, freeze and applied rows; `llamactl qualification
status <rel> --json` and `llamactl qualification list --json` report the
catalog stage, the pin, the freeze, the applied row (`null` when absent,
consistent with pin and freeze), `effectiveStage` and the routing stage;
the `list` text output omits the applied row. The overrides file is
node-local, so every subcommand refuses a non-local `--node` target.

### Reading `llamactl qualification` output

Every subcommand prints plain text on stdout and exits 0
(`packages/cli/src/commands/qualification.ts`). `list`, `status`, `propose`
and `apply` print JSON instead with `--json` — one JSON object for `status`,
`propose` and `apply`, one JSON array of those objects for `list` — and
`evidence` always prints JSON. Every refusal goes to stderr and exits 1.
With no subcommand, or with `help` or `--help`, it prints the usage and
exits 0; an unknown subcommand prints
`Unknown qualification subcommand: <subcommand>`, then the usage.

The line forms below are written space-separated, and only two of them use
tabs in the real output. Each `status` line puts one tab between its label
(the rel, on the first line) and its value; the value keeps its own spaces.
Each `list` row puts a tab between each of its five fields. Every other line
is space-separated exactly as written: the `pin`, `freeze`, `unpin`,
`unfreeze` and `unapply` success lines, the `overrides: <file>` line, the
`proposal`, `demotion` and `none` decision lines, and every `apply: ...`
line.

On a non-local `--node` target, every subcommand exits 1 before reading
anything, with `qualification: overrides are node-local; run this command on
the target node (selected node '<node>' is not local)`.

Every subcommand that takes a rel refuses a missing one with
`qualification <verb>: <rel> is required`, followed by the usage; for
`status` that reads `qualification status: <rel> is required`.

`pin` prints `pinned <rel> at <stage>` and `freeze` prints `froze <rel>`;
`unpin`, `unfreeze` and `unapply` print `unpinned <rel>`, `unfroze <rel>`
and `unapplied <rel>`. Each success adds a second line, `overrides: <file>`,
naming the overrides file it wrote. `pin`, `freeze` and `apply` take
`--author`, which names the author on the row they write; it defaults to the
OS user name, else `operator`.

Part of #518: after a successful `unpin` or `unapply`, when the rel's
routing stage that remains (the catalog stage with the remaining applied and
pin overrides, `catalogQualificationStages`) is experimental or degraded, a
third line `qualification=<stage>` follows the `overrides: <file>` line: an
experimental rel is then served only on an exact model pin, and a degraded one
is still served but ranked behind healthy routes. `unfreeze` never prints it,
since a freeze row has no routing effect, and `pin` already names its stage.
It is a signal only: it never changes the overrides file, routing or the exit
code.

The write refusals are:

- `pin` refuses with `qualification pin: <stage> is required`, or with
  `qualification pin: unknown stage '<stage>' (expected experimental | candidate | validated | production | degraded)`.
- `pin` and `freeze` refuse a missing or empty `--reason` with
  `qualification <verb>: --reason is required`.
- A row that the overrides schema rejects is refused with
  `qualification <verb>: ` followed by the schema's issue messages.
- Removing a row that is absent exits 1 with
  `qualification unpin: no pin override for '<rel>'`,
  `qualification unfreeze: no freeze override for '<rel>'` or
  `qualification unapply: no applied stage for '<rel>'`.

`status <rel>` prints five tab-separated lines: `<rel> <effective stage>`,
`catalog <stage>`, `pin <stage> (<author>): <reason>`,
`freeze <author>: <reason>` and `applied <stage> (<author>): <reason>`. It
prints `-` for an absent value, and `unstaged` as the effective stage when
the rel has no declared stage. The declared stage is the applied stage, else
the catalog stage, else the pin stage (`declaredFor`).

`list` prints no header line. It prints one tab-separated line per rel,
sorted: `<rel> <catalog stage> <pin stage> <frozen> <effective stage>`, over
every rel with a catalog stage plus every rel with an override row.
`<frozen>` reads `frozen` or `-`, an absent catalog or pin stage reads `-`,
and an absent effective stage reads `unstaged`. The text output has no
routing-stage or applied column; `--json` carries both.

`propose` and `apply` each print a decision line, then an apply line. The
decision line is `proposal <rel> <from> -> <to>`,
`demotion <rel> <from> -> <to> (breached: <metrics>)` or
`none <rel>: <reason>`; for a `below-threshold` refusal
` (failed: <metrics>)` is appended. `propose` always follows with
`apply: <status> (nothing written; autoApply has no writer here)`. `apply`
follows with one of three lines:

- `apply: applied <rel> <from> -> <to>`, plus `overrides: <file>`, after a
  write;
- `apply: proposed (nothing written; policy autoApply is off)`;
- `apply: skipped (nothing written)` for a `none` decision.

With `--json`, both print one object with `rel`, `declared`,
`overridesFile`, `decision` and `apply`.

Each `propose` and `apply` refusal exits 1 with a message prefixed
`qualification <verb>: `. They are `--evidence is required` and
`--policy is required`; `cannot read evidence file '<path>'`,
`invalid JSON in evidence file '<path>'` and
`invalid evidence file '<path>': <issues>`, where each issue is prefixed
with its key path, and the same three forms exist for the policy file;
`'<rel>' has no qualification stage`; `invalid policy: <issues>` when the
gate's re-parse of the policy refuses it; and, for `apply` only,
`cannot record applied stage: <detail>` when `writeAppliedStage` refuses the
row or the write fails. Only the Zod refusal guarantees that nothing was
written; an IO failure says nothing about the file.

### Argument refusals for qualification evidence

Before `evidenceCommand` runs, the node-local refusal applies, as described
above. Every refusal below goes to stderr and exits 1
(`packages/cli/src/commands/qualification.ts`), and `parseArgs` reads the
whole argv before any file or database is opened.

The argument checks run in a fixed order. Any positional argument refuses
with `qualification evidence: unexpected positional argument '<arg>'`,
followed by the usage; `<arg>` is the first one, and a later one is never
named. Then `--db`, `--model` and `--map` are checked in that order by
`requiredFlag`, and each missing flag refuses with
`qualification evidence: --db is required` (likewise `--model`, `--map`),
without the usage. That helper is where an empty value counts as missing:
`--db=` refuses, and so does `--db` as the last token.

Then a non-empty `--baseline-model` without a non-empty `--baseline-run-id`
refuses with
`qualification evidence: --baseline-model needs --baseline-run-id`.

Then the map file is read (`readJsonFile`): an unreadable file refuses with
`qualification evidence: cannot read map file '<path>'`, and a file that is
not JSON refuses with
`qualification evidence: invalid JSON in map file '<path>'`. A map that
parses but fails the mapping schema keeps the existing
`invalid map file '<path>': <issues>`, under the same prefix, where the
issues are key-path-prefixed and joined by `; `. All of these happen before
the matrix db is opened, so a bad map is reported even when the db path is
wrong.

Then the db is opened read-only and `readMatrixCellRows`
(`packages/eval/src/qualification/evidence.ts`) queries `matrix_runs`. A
failed open and a failed query share one refusal, where `<message>` is the
SQLite error:
`qualification evidence: cannot read matrix db '<path>': <message>`
So a db without a `matrix_runs` table reads exactly like a db file that
cannot be opened. The cell refusals come next, and every line is printed,
one per entry, before the single exit 1:

- `qualification evidence: no matrix cell for model <model> workload <workload> (metric <metric>)`
  for a candidate cell the map asks for that the matrix does not have, or
  has with `n_rows` of 0 or less;
- `qualification evidence: no baseline matrix cell for model <model> run <run-id> workload <workload>`
  for a baseline cell that is missing or has no rows, reported only for a
  workload that has a candidate cell;
- `qualification evidence: baseline run <run-id> is the candidate cell for model <model> workload <workload>`
  for each workload whose baseline run is the candidate run.

Missing cells and a baseline that is the candidate never print together:
missing cells are checked first, and any refuse before the baseline-is-candidate
check. Last, when every cell is present, the computed evidence goes through
`parsePromotionEvidence`, and a value it refuses gives
`qualification evidence: invalid evidence from matrix cells: <issues>`.

`parseArgs` is shared by every `qualification` subcommand, and its
`VALUE_FLAGS` set has ten entries: `--reason`, `--author`, `--evidence`,
`--policy`, `--db`, `--model`, `--map`, `--run-id`, `--baseline-run-id` and
`--baseline-model`. `evidence` reads only the last six. Each valued flag takes
`--<flag> <value>` or `--<flag>=<value>` (`consumeFlagToken`), and consumes
the next token even when it starts with `--`: `--db --model m-a` sets `--db`
to `--model` and refuses with `unexpected positional argument 'm-a'`. The
other four, `--reason`, `--author`, `--evidence` and `--policy`, also consume
the next token as their value, and `evidence` then silently ignores them:
`--policy p.json` is accepted, and `p.json` is not a positional argument. A
flag outside `VALUE_FLAGS` is also silently ignored, not refused, but it
does not consume the next token, so a value after it becomes a positional
argument and is refused; `--<flag>=<value>` of such a flag is ignored whole.
`--json` is accepted and ignored, because `evidence` always prints JSON. An
empty value reads as absent everywhere, so an empty `--run-id` or
`--baseline-run-id` gives no run restriction and no baseline.

### Qualification flags in the MCP promotions and bench history tools

Both tools read this machine's files and take no node argument (Part of
#518). Both flag the same two stages, `experimental` and `degraded`, and
the flag never changes routing.

`llamactl.promotions.list` (`packages/mcp/src/tools/reads.ts`) returns the
`preset-overrides.tsv` rows as JSON, in file order. The rows pass through
`flagPromotionStages` (`packages/core/src/presets.ts`) with the
`catalogQualificationStages` map (`packages/core/src/workloadRuntime.ts`),
which holds the catalog row's stage, overlaid first by the `applied` rows
and then by the `pin` rows. A row whose rel's stage is `experimental` or
`degraded` carries `qualificationStage` with that stage. Every other stage,
and a rel with no stage, gets a plain copy with no extra key, so its JSON
is unchanged. An `experimental` promotion is inert, because `resolvePreset`
skips it and reports it on `skippedExperimental`; a `degraded` one is still
served, but demoted. The key is a signal for the consumer only and never
changes resolution.

`llamactl.bench.history` (`packages/mcp/src/tools/operator.ts`) returns
`count`, `total`, `legacyCount` and `rows`. The rows are the current
bench-history rows only, filtered by an exact `rel` match when `rel` is
given, sorted newest `updated_at` first and cut to the first `limit` rows
(default 50, max 500). `total` counts the filtered rows, before that cut.
Legacy rows are counted on `legacyCount` and are never returned, so they
are never flagged. A row whose rel's stage is `experimental` or `degraded`
carries `qualificationStage`: an experimental rel is served only on an exact
model pin, and a degraded one is demoted behind healthy candidates. The
stage is the current one, not the stage at record time, so re-pinning a rel
restages every row that names it.

The Ops Chat tools of the same names, `llamactl.promotions.list` and
`llamactl.bench.history`, carry the flag too
(`packages/remote/src/ops-chat/dispatch.ts`). Ops Chat
`llamactl.promotions.list` maps to the router's `promotions` query and
`llamactl.bench.history` maps to `benchHistory`
(`packages/remote/src/router.ts`). Both procedures return the rows without
`qualificationStage`; the Ops Chat dispatch adds it afterwards, from the same
`catalogQualificationStages` map. Ops Chat `llamactl.promotions.list` passes
the rows through `flagPromotionStages`, as the MCP tool does. Ops Chat
`llamactl.bench.history` flags each row by its rel and leaves order, filter
and limit to the procedure. `benchHistory` also returns the legacy rows, each
marked `kind: "legacy"`, sorts them oldest first and returns the last
`limit` rows, so in Ops Chat a legacy row is flagged like a current one. Ops
Chat `llamactl.catalog.list` and `llamactl.workload.list` carry it as well, as
the Ops Chat catalog.list and workload.list section below describes. Ops Chat
`llamactl.catalog.promote` and `llamactl.catalog.promoteDelete` flag their
result rows too; see the catalog promote results section.

Covered by `packages/mcp/test/promotions-list-qualification-tool.test.ts`,
`packages/mcp/test/bench-history-qualification-tool.test.ts` and
`packages/remote/test/ops-chat-qualification-stage.test.ts`.

### Qualification flag in the MCP catalog.list tool

`llamactl.catalog.list` (`packages/mcp/src/tools/reads.ts`, Part of
#518, PR #1133) reads rows on the control plane through
`catalog.listCatalog` (`packages/core/src/catalog.ts`) and takes no node
argument. Its one input `scope` is `all`, `builtin` or `custom`, default
`all`. It returns one entry per (rel, scope), builtin rows first.

The stage comes from the `catalogQualificationStages` map
(`packages/core/src/workloadRuntime.ts`), built from `envMod.resolveEnv()`.
It starts from the catalog row's `qualification` stage, then every
`applied` row overrides it, then every `pin` row, so pin rows win; freeze
rows do not change the stage.

`withQualificationStage` (`packages/mcp/src/tools/shared.ts`) adds
`qualificationStage` only when that stage is `experimental` or `degraded`.
Any other stage, or a rel with no stage, returns the entry itself, so its
JSON, the row count and order are unchanged. The tool description names
`qualificationStage`. An experimental rel is served only on an exact model
pin, and a degraded one is served but ranked behind healthy routes. The
key is a signal only and never changes routing.

MCP entries carry no `installed` field. The Ops Chat tool of the same name
(`packages/remote/src/ops-chat/dispatch.ts`) maps to the router's
`catalogList` procedure (`packages/remote/src/router.ts`), with `scope`
coerced to `all` unless it is `builtin` or `custom`. That procedure adds
`installed` and carries no `qualificationStage`. The Ops Chat dispatch adds the
flag afterwards, as the next section describes.

Covered by `packages/mcp/test/catalog-list-qualification-tool.test.ts`.

### Running the audit-fleet runbook: params, steps and output

Part of #522. The command is
`llamactl runbook run audit-fleet [--dry-run] [--params <json>]`
(`packages/cli/src/commands/runbook.ts`). The CLI arguments, the `--params`
refusals and the pretty-JSON printing are the ones described under the
Running the promote-fastest-vision-model runbook section above, so this
section covers only what is specific to `audit-fleet`.

The runbook (`packages/agents/src/runbooks/audit-fleet.ts`) is a read-only
snapshot. It calls five tools in a fixed order: `llamactl.node.ls`,
`llamactl.promotions.list`, `llamactl.workload.list`,
`llamactl.server.status` and `llamactl.bench.compare`.

Params. The schema is `z.object({}).default({})`. The params schema
is an empty object that is not strict, so any `--params` object is accepted
and its keys are dropped; `audit-fleet` has no params refusal of its own.
Passing `--params '{"anything":1}'` runs exactly the same snapshot.

Dry run. Every step records `dryRun: false`, and `--dry-run` changes
nothing, because the runbook calls no mutation tool.

In-process scope. The steps run in-process like every runbook step: they
read this machine's kubeconfig, preset overrides, workload store and bench
TSVs. There is no `--node` and no dispatch to an agent.

The `llamactl.node.ls` step. The `llamactl.node.ls` step result is
`context`, `cluster` and `nodeCount`; `summary.nodes` passes the tool rows
through with `name`, `endpoint`, `kind`, `hasCloud` and `hasProvider`.
`context` and `cluster` are `null` when the current context or its cluster
is not found.

The `llamactl.server.status` quirk. That tool requires a `workload`
argument (`packages/mcp/src/tools/reads.ts`):
`llamactl.server.status` requires a non-empty `workload` argument, but the
runbook calls it with no arguments. The runbook parses the reply with
`parseToolJson` (`packages/agents/src/types.ts`). The MCP input check
refuses the call, and the error text is not JSON, so the step result and
`summary.serverStatus` are `{ error }` with `tool returned non-JSON: MCP
error -32602: Input validation error: Invalid arguments for tool
llamactl.server.status: <issues>`. The runbook's try/catch around that one
step records the message as `{ error }`, so `ok` stays true and the exit
code stays 0. With the real in-process tools this step always records that
error. The agents tests only see a status object because they use fake tool
clients.

Throws elsewhere. The catch lives in `runRunbook`
(`packages/agents/src/harness.ts`), which wraps the whole runbook execute. Only the
`llamactl.server.status` step is caught; a throw in any other step makes
`runRunbook` return `ok: false` with an empty `steps` array.

The installed-and-benched filter. A row counts as installed and benched
only when it is installed, `tuned` is set and `Number.parseFloat` of its
`gen_tps` is above 0; `genTps` is the recorded string, unchanged. So a
`gen_tps` of "0", a missing one or a non-numeric one is excluded. A value
with a leading number, such as "12.5 t/s", is kept because `parseFloat`
reads the prefix.

Covered by `packages/agents/test/audit-fleet.test.ts`,
`packages/agents/test/e2e-golden-path.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/522-audit-fleet-runbook-params-steps-output.test.ts`.

### Reading the qualification flag in the audit-fleet runbook

`llamactl runbook run audit-fleet` (`packages/cli/src/commands/runbook.ts`,
Part of #518, PR #1088) runs the read-only runbook in
`packages/agents/src/runbooks/audit-fleet.ts` through the in-process MCP
tools. It prints the result as pretty JSON on stdout and exits 0 when `ok`
is true.

The runbook calls the fleet reads in a fixed order: `llamactl.node.ls`,
then `llamactl.promotions.list`, then `llamactl.workload.list`, then
`llamactl.server.status`, and finally `llamactl.bench.compare` with
`classFilter: "all"` and `scopeFilter: "all"`. It does no stage lookup of
its own: every stage comes from those tools, and so from the control
plane's catalog and qualification overrides file.

Bench rows need interpretation. `benchCompare`
(`packages/core/src/bench/compare.ts`) carries every stage on
`qualificationStage`, including a pinned `validated`; the narrowing happens
in the runbook. There `routingFlag` keeps only `experimental` and
`degraded`. `installedAndBenched` keeps only rows that are installed,
tuned, and have `gen_tps` above 0. Each `installedAndBenched` summary entry
is `rel`, `class` and `genTps`, plus `qualificationStage` only for those
two stages.

The `llamactl.bench.compare` step result is `inspected`,
`installedAndBenched`, `experimental` and `degraded`; the two stage counts
cover installed+benched rows only. The `llamactl.promotions.list` step
result is `count`, `experimental` and `degraded`. `summary.promotions`
passes the tool rows through unchanged, with the `qualificationStage` that
`flagPromotionStages` (`packages/core/src/presets.ts`) set. The
`llamactl.workload.list` step result is `count`, `experimental` and
`degraded`; the two counts are taken over the tool rows' `qualificationStage`,
narrowed by `routingFlag`, so a ModelRun that targets an alias (not flagged by
the tool) is not counted. `summary.workloads` passes the rows through with the key that
`withQualificationStage` (`packages/mcp/src/tools/shared.ts`, applied in
`packages/mcp/src/tools/reads.ts`) added.

The stderr log line `audit-fleet: <n> nodes, <n> promotions, <n> workloads, <n> benched models`
carries no stage counts. The flag is a signal only and never changes
routing. The runbook mutates nothing, and `ok` and the exit code are
unchanged.

Covered by `packages/agents/test/audit-fleet-qualification.test.ts`.

### Running the onboard-new-gpu-node runbook

Part of #522.
`llamactl runbook run onboard-new-gpu-node --params '{"name":"<node>","bootstrap":"<blob>"}'` runs
`packages/agents/src/runbooks/onboard-new-gpu-node.ts` through the in-process MCP harness
(`packages/agents/src/harness.ts`). The CLI arguments, the `--dry-run` flag, the JSON printing
and the exit code are the ones described under the promote-fastest-vision-model runbook
(`packages/cli/src/commands/runbook.ts`). The runbook is registered in
`packages/agents/src/runbooks/index.ts`. It writes this machine's kubeconfig and embersynth.yaml,
never an agent's.

`name` is the kubeconfig node name. `bootstrap` is the base64 blob that `llamactl agent init`
emits on the new host. Both are required non-empty strings. A missing or empty one is refused
before any tool is mounted, with
`runbook: runbook onboard-new-gpu-node: invalid params — <issues>`, and the command exits 1. The
schema is not strict, so unknown keys in `--params` are dropped.

Step 1 calls `llamactl.node.add` (`packages/mcp/src/tools/mutations.ts`) with `dryRun: true`, with
or without `--dry-run`, so the blob is checked before anything is written. `decodeBootstrap`
(`packages/core/src/config/agent-config.ts`) reads the blob as base64url JSON and needs string
`url`, `fingerprint`, `token` and `certificate` fields. A blob it refuses comes back as
`{ ok: false, error }` with `invalid bootstrap blob: <message>`. The runbook then stops with
`ok: false`, the error `bootstrap blob rejected: invalid bootstrap blob: <message>` and only that
step recorded, even under `--dry-run`. A good blob previews `node` (`name`, `endpoint`,
`fingerprint`) and the message `would add node <name> pointing at <url>`. The preview does not read
the kubeconfig, so it cannot see a missing current context or a node that already has the name.

Under `--dry-run` the run stops there. `summary` is `{ dryRun: true, name, preview }`, and stderr
gets `onboard-new-gpu-node: dry-run — would add <name> and sync embersynth`. The dry run never
calls `llamactl.embersynth.sync`, so embersynth.yaml is not previewed.

Without `--dry-run`, step 2 calls `llamactl.node.add` again with `dryRun: false`. It writes the
node into the current context's cluster through `upsertNode`
(`packages/core/src/config/kubeconfig.ts`), which replaces a node already named `<name>` instead of
refusing it. It also sets the current context's user token to the blob's `token`. The write is a
plain load followed by `saveConfig`, not `mutateConfig`, so it takes no lock on the kubeconfig.
Unlike `llamactl node add` (`packages/cli/src/commands/node.ts`), which probes the node before it
writes unless given `--force`, the tool does no probe, so nothing in the runbook checks that the
new agent answers. With no current context the tool returns `{ ok: false, error }` with
`no current context in kubeconfig`. The runbook stops with that error, or with `node.add failed`
when the reply carries no error text. Success returns `ok: true`, `name`, `endpoint` and
`fingerprint`.

Step 3 calls `llamactl.node.ls` (`packages/mcp/src/tools/reads.ts`) and records
`{ confirmed, totalNodes }`, not the node rows. When no node in the current context's cluster has
the name, the runbook stops with `node <name> not visible in kubeconfig after add`, and the step 2
write stays.

Step 4 calls `llamactl.embersynth.sync` (`packages/mcp/src/tools/embersynth.ts`) with
`dryRun: false` and no `path`, so it rewrites the default embersynth.yaml. It records the payload
verbatim: `ok`, `path`, `nodes`, `profiles` as a count, `syntheticModels`, and `degradedNodes`
when that is non-empty. The runbook does not check that payload. It logs
`onboard-new-gpu-node: <name> joined cluster <cluster> (<n> total nodes)` on stderr. The cluster
there is always a name, because a null cluster has no nodes and fails step 3 first. It returns
`summary` `{ name, endpoint, cluster, totalNodes }`, where `endpoint` is `null` when the add reply
had none.

The step 1 preview, a refused blob, a successful add and a successful embersynth write each write
an MCP audit entry through `appendAudit`. A `llamactl.node.add` entry's input carries `name` and
`dryRun`, never the blob. A refused blob's entry does record the decode error message, which can
quote part of the decoded text; the no-current-context refusal writes no audit entry, and neither
does a tool that throws, such as a failed embersynth.yaml write. So a successful wet run records
two `llamactl.node.add` entries and one `llamactl.embersynth.sync` entry. A tool that throws with
a plain-text message reaches the runbook as the non-JSON reply `tool returned non-JSON: <text>`
(`packages/agents/src/types.ts`). `runRunbook` then returns `ok: false` with an empty `steps`
array. A node written in step 2 stays in the kubeconfig, although the result no longer shows it.
The runbook installs no infra and runs no bench. After onboarding, run
`llamactl --node <name> bench preset <rel>` by hand.

Covered by `packages/agents/test/onboard-new-gpu-node.test.ts`,
`packages/agents/test/runbook-drain-onboard-steps.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/522-onboard-new-gpu-node-runbook-params-steps-output.test.ts`.

### Qualification flags in the Ops Chat catalog.list and workload.list tools

Ops Chat `llamactl.catalog.list` and `llamactl.workload.list` map to the
router's `catalogList` and `workloadList` procedures
(`packages/remote/src/router.ts`). Both procedures return their rows without
`qualificationStage`.

`packages/remote/src/ops-chat/dispatch.ts` adds the key per row afterwards,
matched by `rel`, from the same `catalogQualificationStages` map
(`packages/core/src/workloadRuntime.ts`): the catalog row's stage first, then
every `applied` row, then every `pin` row, so `pin` rows win; `freeze` rows do
not change the stage. The key is added only when that stage is `experimental`
or `degraded`.

Every other row, the row count and the order are unchanged, and catalog rows
keep `installed`, which only the router procedure adds. A ModelHost row is
flagged by its first hosted rel.

The key matches the row's `rel` exactly. A ModelRun that targets an alias
carries the alias string in `rel` and is not flagged, the same as MCP
`workload.list`. The key is a signal for the consumer only and never changes
routing.

Covered by
`packages/remote/test/ops-chat-catalog-workload-qualification.test.ts`.

### Qualification flag in the MCP workload.apply dry-run preview

`llamactl.workload.apply` (`packages/mcp/src/tools/mutations.ts`, Part of
#518) is the MCP apply tool for a single ModelRun or ModelHost manifest. With
`dryRun` set it parses the YAML and returns `dryRun: true`, a `would`
preview of the parsed `kind`, `name` and `node`, and a `message`; it applies
nothing.

The flag keys off the rel the manifest itself names: a ModelRun's
`spec.target.value`, or a ModelHost's first `hostedModels` rel. That rel is
matched exactly against the stage map, so a ModelRun that targets an alias
carries the alias string and is not flagged, the same as `workload.list`.

The stage comes from `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`), built from `envMod.resolveEnv()`:
the catalog row's stage first, then every `applied` row, then every `pin`
row, so `pin` rows win; `freeze` rows do not change the stage.

`qualificationStage` is added to `would` only when that stage is `experimental`
or `degraded`. Any other stage, and a rel with no stage, leaves the preview as
the plain kind/name/node. `message` is unchanged, and so is the audit row.
A manifest that names no rel keeps that base shape, and an invalid manifest is
still the same `invalid workload manifest` tool error with no preview.

An `experimental` rel is served only on an exact model pin, and a `degraded`
one is served but ranked behind healthy routes. The key is a signal for the
consumer only: it never changes routing or what the wet apply does, and the
wet path is untouched. Ops Chat `llamactl.workload.apply` carries the same
flag on its `wouldApply` preview; see the next section.

Covered by
`packages/mcp/test/workload-apply-dry-run-qualification-tool.test.ts`.

### Qualification flag in the Ops Chat workload.apply dry-run preview

`llamactl.workload.apply` (`packages/remote/src/ops-chat/dispatch.ts`, Part of
#518) maps the Ops Chat apply tool onto the router's `workloadApply`
procedure. With `dryRun` set the preview is `{ dryRun: true, wouldApply:
{ bytes } }`, the manifest's byte length; it applies nothing.

On the dry-run path the preview also keys the qualification stage off the rel
the manifest itself names: a ModelRun's `spec.target.value`, or a ModelHost's
first `hostedModels` rel. That rel is matched exactly against the stage map,
so a ModelRun that targets an alias carries the alias string, which matches no
catalog rel, so it is not flagged, the same as the MCP tool. The stage comes
from `catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`),
built from `envMod.resolveEnv()`: the catalog row's stage first, then every
`applied` row, then every `pin` row, so `pin` rows win.

`qualificationStage` is added to `wouldApply` only when that stage is
`experimental` or `degraded`. A YAML that cannot be parsed, or that names no
rel, keeps the plain `bytes` preview. The wet path is untouched.

An `experimental` rel is served only on an exact model pin, and a `degraded`
one is served but ranked behind healthy routes. The key is a signal for the
consumer only: it never changes routing or what the wet apply does. The #519
NodeRun knob warnings (`knobScopeWarnings`, `inertKnobWarnings`) are separate
top-level fields beside `wouldApply` (see docs/dynamic-residency.md) and never
change `wouldApply`.

Covered by
`packages/remote/test/ops-chat-workload-apply-dry-run-qualification.test.ts`.

### Qualification flag in the Ops Chat composite.apply dry-run preview

`llamactl.composite.apply` (`packages/remote/src/ops-chat/dispatch.ts`, Part of
#518) forwards `dryRun` to the router's `compositeApply` procedure, which
returns the parsed manifest plus the order and implied edges — no synthesized
preview at the dispatch layer.

On the dry-run result the dispatch adds a top-level
`workloadQualificationStages` list of `{ name, rel, qualificationStage }`, in
manifest order, one entry per workload whose target is a rel at stage
`experimental` or `degraded`. `name` is the workload's `spec.node`. The stage
comes from `catalogQualificationStages`: the catalog row's stage first, then
every `applied` row, then every `pin` row, so `pin` rows win.

An alias target is not flagged, and neither are workloads at other stages or
unmapped rels; when nothing is flagged the key is omitted, and the NodeRun
`knobScopeWarnings` / `inertKnobWarnings` (Part of #519, see
docs/dynamic-residency.md) are added independently. The wet run is untouched —
the procedure result is passed through verbatim.

The flag is a signal for the consumer only: it never changes routing or what
the wet apply does. It mirrors `llamactl composite apply --dry-run` and the
MCP tool.

Covered by
`packages/remote/test/ops-chat-composite-apply-dry-run-qualification.test.ts`.

### Qualification flag in the MCP workload.delete dry-run preview

`llamactl.workload.delete` (`packages/mcp/src/tools/mutations.ts`, Part of
#518) is the MCP delete tool for a single persisted workload manifest. With
`dryRun` set it returns the dry-run result fields — `found`, `kind`, `node`,
`rel` and a `message` — and deletes nothing.

The flag keys off the rel the manifest itself names, exactly the rel
`workload.list` keys off: a ModelRun's `spec.target.value`, or a ModelHost's
first `hostedModels` rel (its projected first hosted rel). That rel is matched
exactly against the stage map, so a ModelRun that targets an alias carries the
alias string and is not flagged, the same as `workload.list`.

The stage comes from `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`), built from `envMod.resolveEnv()`:
the catalog row's stage first, then every `applied` row, then every `pin` row,
so `pin` rows win; `freeze` rows do not change the stage.

`qualificationStage` is added to the dry-run result only when that stage is
`experimental` or `degraded`. Any other stage, an unmapped rel, and a missing
manifest all keep the plain base shape. `message` is unchanged, and so is the
audit row.

An `experimental` rel is served only on an exact model pin, and a `degraded`
one is served but ranked behind healthy routes. The key is a signal for the
consumer only: it never changes routing or what the wet delete does, and the
wet run and the path-traversal guard are untouched. The Ops Chat
`llamactl.workload.delete` preview carries no rel and no flag.

Covered by
`packages/mcp/test/workload-delete-dry-run-qualification-tool.test.ts`.

### Reading `llamactl apply -f` output for a z13 template

Part of #522. Runbook step 5 runs
`llamactl apply -f templates/workloads/<file>`. Each z13 template is a
ModelHost with `enabled: false` and `node: z13`, so apply takes the
disabled ModelHost path through `applyModelHostFromRaw`
(`packages/cli/src/commands/workload.ts`) and `applyManifest`
(`packages/remote/src/workload/apply.ts`). The path can also be given as
`--file <path>`, `--file=<path>` or a bare positional argument. This
section covers apply without `--managed`; the managed path is out of
scope.

The CLI stores the manifest as disabled through
`preserveDisabledModelHostIntent` before it contacts any node.
`applyManifest` then hands a disabled ModelHost to `disableModelHost`,
which calls the z13 agent's `modelHostStop` for the template's
`metadata.name`. Step 5 starts nothing, but it still needs the z13 agent
to answer.

When the stop call returns with no refusal, apply exits 0 and prints the
line a started host prints:
`modelhost/<name>: ModelHost ready at http://<host>:<port> pid=remote`.
For `templates/workloads/gufo-glm53-exp-z13.yaml` that is
`modelhost/gufo-glm53-exp: ModelHost ready at http://127.0.0.1:8081 pid=remote`.
The line does not mean the engine is up: `pid=remote` stands for the null
pid of the disabled path. With `--json`, the object has `action` set to
`started`, `kind` `ModelHost`, `name`, `pid` null and `endpoint`, so
`action` reads `started` here too. Read the phase from
`llamactl get workloads` (step 3), not from this line.

When the template's first `hostedModels` rel has routing stage
`experimental` or `degraded`, a second line follows:
`  qualification: experimental (served only on an exact model pin)` or
`  qualification: degraded (served but ranked behind healthy routes)`.
`--json` carries `qualificationStage` instead. The stage comes from
`catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`).
The `gufo-glm53-exp` rel is the `glm53-flash-aj-iq2xxs` catalog row,
whose stage is `experimental`, so this apply prints the experimental line
unless a qualification pin or applied row changes the stage.

Each refusal is on stderr with exit 1:

- A flag error prints the whole usage instead of the specific error: an
  unknown flag, no manifest path, `--evict` with no value or a second
  positional argument. `-h` or `--help` prints the usage on stdout and
  exits 0.
- `apply: file not found: <absolute path>`: the path is resolved against
  the working directory first.
- `apply: manifest YAML is not parseable`.
- `apply: use --managed with the owner agent for this runtime` when
  `LOCAL_AI_RUNTIME_DIR` holds the managed-runtime marker: every ModelHost
  apply without `--managed` is refused there, before the `--force` check
  and before anything is stored.
- `apply: --force is not supported for ModelHost manifests`, before
  anything is stored.
- `apply: ModelHost manifest rejected: <schema error>`, before anything
  is stored.
- `apply: modelHostStop refused: <error>` when the agent refuses the
  stop, for example the stop-fence refusals step 3 lists, and
  `apply: modelHostStop failed: <message>` when the stop call throws. In
  both cases the manifest is already stored as disabled, so a retry
  rewrites the same file. A disabled apply is never refused for its bind.
- `apply: <message>` when resolving the node client for the template's
  `spec.node` throws inside `applyModelHostFromRaw`. The disabled manifest
  is already stored by then too.

Covered by
`packages/core/test/docs/dynamic-fleet-models/522-apply-template-output-refusals.test.ts`.

## Exclusive-window runbook

Manual procedure, before DF-06 / #279 automates the swap.

Every z13 template is committed `enabled: false`. Enabling one needs
an operator-approved window that swaps production out, as the template
headers say. The residency-group guard above blocks a second
same-group ModelHost, but it does not cover the production workload,
whose name and group membership are node-local and not in this repo —
swapping production out stays an operator step.

The thirteen z13-large-gpu templates (runtime-arm label where present, and
port):

| metadata.name                         | runtime arm                | port |
| ------------------------------------- | -------------------------- | ---- |
| `gufo-glm53-exp`                      | `G2c8-incoai-dc77ff1c99ee` | 8081 |
| `libosmos-ds41-d-o2-t00-z13`          | `D-O2-T00`                 | 8099 |
| `libosmos-ds41-ud-iq1m`               | `libosmos-934b51b932be`    | 8085 |
| `libosmos-ds41-ud-iq1s`               | `libosmos-934b51b932be`    | 8092 |
| `llamacpp-deepseek41-flash-iq1s`      | none                       | 8084 |
| `llamacpp-ds41-ud-iq1m-hip-b12206`    | `D-L-cf34d311332e`         | 8090 |
| `llamacpp-glm53-g-h1-t03-z13`         | `G-H1-T03`                 | 8098 |
| `llamacpp-glm53-hip-b12206`           | `G-H1-cf34d311332e`        | 8087 |
| `llamacpp-glm53-vulkan-halo`          | `G-V1-e742170e08db`        | 8086 |
| `llamacpp-mimo-m-v1-t06-z13`          | `M-V1-T06`                 | 8097 |
| `llamacpp-mimo26-bpw25-vulkan-b12206` | `M-V2-cf34d311332e`        | 8089 |
| `llamacpp-mimo26-bpw25-vulkan-halo`   | `M-V1-e742170e08db`        | 8088 |
| `llamacpp-mimo26-flash-bpw25`         | none                       | 8083 |

Steps:

1. Get operator approval for the window.
2. Record the current state with `llamactl get workloads` and
   `llamactl residency status --node <node>`. Its `Lifecycle:` block lists
   the serving process's `residency_states` rows, one
   `<model>  <state>  group <group>  version <n>` line each, and its
   `Exclusive:` line reads `no violations` or `violation in <group>:
<members>` (see
   [dynamic-residency.md](dynamic-residency.md#status-plan-and-apply-profile)).
   After production is stopped in step 3 and before step 6, run it again
   and open the window only when no other `z13-large-gpu` row occupies the
   group: in step 6 another `loading` or `warming` row, or a `ready` row
   whose workload is not proven down, refuses the start with
   `ExclusiveGroupOccupied`. A node with no residency store prints
   `Lifecycle:  0 workload(s) (scope: serving-process)` and `Exclusive:  no
violations`; an unreadable store prints `Lifecycle:  unavailable (store
unreadable; scope: serving-process)` or `Lifecycle:  unavailable
(lifecycle rows unreadable; scope: serving-process)` and no
   `Exclusive:` line, and an agent that predates the section prints no
   `Lifecycle:` line.
3. Stop production: `llamactl disable <production-workload>` (the
   node-local production workload name; it is not in this repo).
   Confirm it reads Stopped in `llamactl get workloads`.
   `llamactl get workloads` prints one row per manifest under the
   columns `NAME`, `NODE`, `KIND`, `PHASE` and `REL`, where `KIND` is
   `modelrun` or `modelhost` and `REL` is a ModelRun's target or a
   ModelHost's hosted model rels joined by commas; an empty store
   prints `No workloads registered.` and `--json` prints the rows as a
   JSON array instead. A ModelHost whose `spec.node` is `local` reads
   `Stopped` when it has no runtime state file, `Unreachable` when a
   state file exists but its endpoint does not answer, `Foreign` when
   the endpoint answers but its recorded pid is not alive or another
   pid holds its port, and `Running` otherwise; any other ModelHost,
   including every z13 template (`node: z13`) even when llamactl runs
   on z13 itself, reads what its node's agent reports: `Running`,
   `Stopped`, `unknown` when the node cannot confirm the recorded pid,
   or `Unreachable` when the node query fails or misses its deadline
   (10 s by default, or the node's `rpcTimeouts.queryMs` in the
   kubeconfig). A ModelRun reads `Foreign` when a process llamactl did
   not record answers on its port, `Running` when its node reports the
   server up on the manifest's target, `Mismatch` when it is up on
   another rel, `Stopped` otherwise, including when the node cannot
   confirm the recorded pid, and `Unreachable` when the node query
   fails or misses its deadline; a gateway ModelRun shows its stored
   phase, `Pending` when none was written. Below the table, a
   non-loopback ModelHost adds a `warning: modelhost/<name> binds an
   unauthenticated engine to <host:port>` line, an externally managed
   ModelHost adds a `note: modelhost/<name> is managed by <controller>`
   line, and a row whose node query failed adds `unreachable:
   <kind>/<name> on node <node>, last answered <time|never>: <error>`.
   `Stopped` confirms the stop only when `llamactl describe workload
   <production-workload>` shows no `"identityUnknown": true` under
   `LiveStatus:`, because a ModelRun whose recorded pid cannot be
   confirmed also reads `Stopped` while its process may still be
   resident; `Unreachable`, `Foreign` and `unknown` never prove the
   process is gone. With the lease
   registry on (`LLAMACTL_RESIDENCY_LEASES`), the node stop fence can
   refuse a disable: `llamactl disable` exits 1 with `disable:
serverStop refused: <reason>: <ids>` for a ModelRun (the `: <ids>`
   part is left out when no ids are reported) or `disable:
modelHostStop refused: <reason>: <ids>` for a ModelHost, where
   `<reason>` is `LeasesActive`, `DrainInProgress`, `SessionsActive` or
   `SessionsUnknown`. The manifest is already stored with `spec.enabled:
false`, but nothing was stopped and the engine keeps serving. Before
   the window, check the `Sessions:` section of `llamactl residency
status --node <name>`; the disable never releases sessions, so the
   overrides are `llamactl residency release-session <sessionId> --yes
--node <name>` for an idle binding and `llamactl residency
force-unload <workload> --reason <text> --yes --node <name>`, after
   which run the disable again. An in-flight binding refuses the release
   as `SessionInFlight` unless `--force` is given, and a forced release
   leaves its leases held, so the stop still refuses as
   `LeasesActive`; force-unload is the override then.
4. Diff the template against the z13 state copy. Recheck shard names,
   digests and the pinned runtime before enabling a host.
5. `llamactl apply -f templates/workloads/<file>`. The template is
   committed `enabled: false`, so this stores the manifest disabled
   and does not start the engine.
6. `llamactl enable <name>`. This loads the stored manifest, sets
   `spec.enabled=true` and re-applies. `enable` fails with
   "workload not found" for a name that was never applied. If the
   start is refused with "already has … ModelHost …", stop that peer
   first. When the agent's residency store exists, the start can also
   be refused with "residency lifecycle refused <name> …:
   `ExclusiveGroupOccupied` …" (a same-group row still occupying;
   inspect with `llamactl residency status --node <name>`), or with
   "residency lifecycle refused <name>: profile switch in flight on
   this node; retry after it settles" (#741; see
   [dynamic-residency.md](dynamic-residency.md#direct-modelhost-start-and-stop)).
   What `enable` and `disable` print, refuse and store is in
   [Arguments, output and refusals of enable and disable](#arguments-output-and-refusals-of-enable-and-disable).
7. Wait for the readiness probe, then `llamactl describe workload <name>`.
   For a ModelHost, `llamactl describe workload <name>` prints the
   manifest as `Name:`, `Kind:`, `Node:`, `Engine:`, `Binary:`,
   `Models:`, `Endpoint:`, `Enabled:`, `ExtraArgs:` and
   `RestartPolicy:` lines, an `IdleHold:` line only when the manifest
   carries the idle hold, then its history (for a `local` host a
   `Source:` line and the conditions only when the node reports them;
   for any other host always a `Source: controller history` line, then
   a `NodeHistory:` line when the node reports its own conditions), and
   last a `LiveStatus:` block holding the node's `modelHostStatus`
   JSON. It prints no `PHASE` column: the engine is up when
   `LiveStatus:` carries `"state": "Running"` with its `"pid"`;
   `"state": "Stopped"` without `"identityUnknown": true` means no live
   recorded process, `"state": "Stopped"` with `"identityUnknown": true`
   means the node cannot confirm the recorded pid and the engine may
   still be resident, and an `"error"` object means the node query failed
   or missed its deadline. For a ModelRun it prints `Name:`, `Node:`,
   `Target:`, `ExtraArgs:` and `RestartPolicy:` lines, an optional
   `IdleHold:` line, a `Status:` line reading
   `phase=<phase> endpoint=<endpoint|none> pid=<pid|none> since=<time>`
   when the manifest has a stored status, and the node's `serverStatus` JSON
   under `LiveStatus:`, whose `"state"` is `"up"` or `"down"`;
   `"down"` with `"identityUnknown": true` means the recorded pid
   cannot be confirmed and the server may still be resident, an
   `"error"` object means the node query failed or missed its deadline,
   and the `Status:` line is the stored status, not a live probe.
8. Run the eval against the engine the window started, with `--url`
   pointing at it: `llamactl eval perf --url <http://...> --engine
<llamacpp|omlx|gufo|kapitsa> --model <id>` for perf evidence (see
   [Capturing evidence for an arm](#capturing-evidence-for-an-arm)), or
   `llamactl eval run <model> --url <http://...>` for the four
   sub-benches, where `<model>` is only the leaderboard tag and nothing
   is spawned or killed. Without `--url`, `llamactl eval run <model>`
   spawns its own sandbox engine in the CLI process, beside the
   window's engine, so when the local residency store exists on the
   host running the eval and the catalog row for `<model>` declares
   `z13-large-gpu`, it reads that store read-only and exits 1 without
   spawning: `eval run: residency lifecycle refused <model> downloaded
-> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is
held by <member> in state <state>`. On the agent host the window's
   own workload is such a holder: `llamactl enable` in step 6 records
   its `loading`, `warming` or `ready` row in `z13-large-gpu`, and the
   check counts every occupying row, so an in-window `eval run` without
   `--url` refuses there (see
   [dynamic-residency.md](dynamic-residency.md#direct-modelhost-start-and-stop)).
9. Exit the window: `llamactl disable <name>`, then
   `llamactl enable <production-workload>`, then verify Running and
   readiness. Verify Running as `Running` in the `PHASE` column of
   `llamactl get workloads` for the production workload and, in
   `llamactl describe workload <production-workload>`,
   `"state": "Running"` under `LiveStatus:` for a ModelHost or
   `"state": "up"` for a ModelRun. A disable is never blocked by this
   bookkeeping and at worst logs "not recorded" (#741). The stop fence is
   separate from this bookkeeping and can refuse the exit-step disable the
   same way (see step 3). After `llamactl disable <name>` and before
   `llamactl enable <production-workload>`, run
   `llamactl residency status --node <node>` again. A confirmed stop walks
   the window workload's row `ready` -> `draining` -> `unloading` ->
   `downloaded`, which frees `z13-large-gpu`, and a stop that throws walks
   it to `failed`, which does not occupy the group either. An unconfirmed
   stop (the process may still be alive) is never recorded: the agent logs
   `[residency] lifecycle <name> stop not recorded: unconfirmed stop
(process may be alive)` and the row stays occupying, so a later
   same-group start is refused with `ExclusiveGroupOccupied` until the
   workload is proven down, and an `eval run` without `--url` keeps
   refusing while the row occupies. With the lease registry on
   (`LLAMACTL_RESIDENCY_LEASES`), `llamactl residency force-unload <name>
--reason <text> --yes --node <node>` is the override: it runs the same
   stop, so it is confirmed only once the engine process is verified gone,
   and a confirmed force-unload walks the row to `downloaded` while an
   unconfirmed one keeps it occupying. Without the lease registry,
   force-unload exits with `residency force-unload: Unavailable: no
residency lease registry installed; nothing to fence`, stops nothing
   and leaves the row as it is. Close the window when `Exclusive:` reads
   `no violations` and the window workload's row is not `loading`,
   `warming` or `ready`; a `ready` row left by an unconfirmed stop can be
   closed over only once its engine process is proven down, since it then
   no longer refuses a direct start but still refuses an `eval run` without
   `--url`.

Never run two group members at once, given the two-process race in
the guard.

### Arguments, output and refusals of delete workload

Part of #522. `packages/cli/src/commands/workload.ts` implements `runDelete`,
`parseDeleteArgs`, `deleteModelRun` and `deleteModelHost`; `packages/remote/src/workload/store.ts`
resolves names with `loadWorkloadByNameAny` and removes manifests with
`deleteWorkload`; `packages/core/src/residency/managed-runtime.ts` supplies the
managed-residency marker; and `packages/cli/src/dispatcher.ts` strips the global
flags first. Coverage: `packages/cli/test/workload-cli-args.test.ts` and
`packages/cli/test/workload-delete.test.ts`.

Usage is `llamactl delete workload <name> [--keep-running] [--force]`, and
`delete workloads` is accepted too. `runDelete` takes the first two arguments as
kind and name, and `parseDeleteArgs` parses only what follows them; it runs
before the kind check. Within those arguments, `--keep-running` and `--force`
are flags, and `-h` or `--help` prints the usage on stdout and exits 0. Anything
else, a second positional included, prints `delete: unknown argument <arg>` on
stderr and exits 1, and the first bad argument wins. Because parsing comes
first, `delete workload <name> --help` prints help even when the name does not
exist. A bare `delete workload --help` reads `--help` as the name and exits 1
with `delete: workload manifest not found: <workloads-dir>/--help.yaml`. A
missing or unknown kind, or a missing name, prints the usage on stderr and exits
1; that includes `llamactl delete --help`.

`delete noderun <name>` (or `noderuns`) is a separate kind. It prints
`deleted noderun/<name>`, or `delete: noderun <name> not found` and exits 1. It
is not gated by the managed marker.

For the workload kind, before any manifest is read, the CLI checks its own
`LOCAL_AI_RUNTIME_DIR` for a `managed-residency-v1` file
(`hasManagedRuntimeMarker`). If the file is present, the CLI prints
`delete: ManagedWorkloadRetirementRequired` and exits 1; any lstat error other
than ENOENT also counts as present.

The manifest is `<name>.yaml` under `LLAMACTL_WORKLOADS_DIR`, or under
`workloads` in the llamactl home when the variable is unset. ModelHosts share
that directory. An absent file is refused as
`delete: workload manifest not found: <path>`. A name that escapes the
directory, such as `delete workload sub/../../x`, is refused as
`delete: workload path escapes workloads dir: <path> not within <dir>`. A
manifest that fails schema parsing is refused with `delete: ` plus the parser
message.

Unless `--keep-running`, the ModelRun path queries serverStatus on the
manifest's `spec.node`, passing the manifest's `spec.endpoint` when it sets one,
bounded by a deadline: the node's `rpcTimeouts.queryMs` in the kubeconfig, else
10 s. When the node reports state up and the running rel
equals the manifest's target, the CLI calls the agent's serverStop procedure
(the one `server stop` uses) with a 5 s grace and prints
`stopped server on node <node>`. Up with a different rel prints
`skipped stop: node <node> is running a different rel (<rel>)` (`unknown` when
the rel is absent) and leaves that server alone; any other state prints nothing.
A refused stop keeps the manifest and exits 1:
`delete: node <node> refused to stop (<reason>: <ids>); manifest preserved`,
where the reason is one of LeasesActive, DrainInProgress, SessionsActive or
SessionsUnknown and `: <ids>` is dropped when the list is empty; otherwise
`delete: node <node> refused to stop (pid identity unverifiable); manifest
preserved`. The release-session and force-unload overrides are documented in
[dynamic-residency.md#session-affinity](dynamic-residency.md#session-affinity).
A missed status deadline without `--force` prints
`delete: node <node> did not answer the status query in time (<message>);
manifest preserved. Retry, or pass --force to delete anyway (its server may keep
running).` and exits 1. With `--force`, a missed deadline — like any other
failure of the status or stop call, including serverStop throwing — only prints
`warning: failed to reach node <node>: <message>` on stderr, and the delete
continues. Then rpc-server workers are stopped in reverse spec order with a 3 s
grace: each success prints `stopped rpc-server on worker <node>` and a failure
prints `warning: failed to stop rpc-server on <node>: <message>`, which is best
effort and does not stop the delete. Then the manifest is removed and the CLI
prints `deleted modelrun/<name>` with exit 0. `--keep-running` skips both the
server stop and the worker stops.

Unless `--keep-running`, the ModelHost path calls modelHostStop on `spec.node`
with no deadline. A reply with ok false prints
`delete: node <node> refused to stop (<reason>); manifest and runtime state
preserved`, where `<reason>` is the reply's error or `stop refused`, and exits 1.
Success prints `stopped modelhost on node <node>`; a thrown call prints
`warning: failed to reach node <node>: <message>` and continues. Then the
workload's runtime dir under the CLI machine's runtime dir is removed, then the
manifest goes, and the CLI prints `deleted modelhost/<name>`. `--force` has no
effect on a ModelHost. `--keep-running` skips the stop and keeps the runtime
dir.

The store delete removes the manifest file and, for a ModelHost, its controller
history (#308). A file that vanished between the load and the delete prints
`delete: workload '<name>' not found in store` and exits 1.

`extractGlobalFlags` removes `--node` (or `-n`), `--context` and `--cluster-config`
before `runDelete` runs. `--node` neither redirects nor is refused: every stop goes to
the manifest's `spec.node`.

Operator note: an exit 0 after a warning never proves the engine is down; check
with `llamactl residency status --node <node>`. To exit a window, prefer
`llamactl disable` (step 9) over delete, which also drops the manifest.

### Arguments and refusals for get workloads and describe workload

Part of #522. `packages/cli/src/commands/workload.ts` implements both argument
parsers and the output contract, `packages/remote/src/workload/store.ts` resolves
workload names to manifest files, and `packages/cli/src/dispatcher.ts` removes the
global flags before either command runs.

`get workloads` usage is `llamactl get workloads [--json]`; `get workload` is
accepted too. `runGet` scans every argument after the subcommand left to right
before it checks the subcommand. `--json` selects JSON. `-h` or `--help` prints
the usage on stdout and exits 0. Any other argument prints
`get: unknown argument <arg>` on stderr and exits 1, and the earlier bad argument
wins. A missing or unknown subcommand prints the usage on stderr and exits 1.
That includes `llamactl get --help`, where `--help` is the subcommand, so
`llamactl get --help` prints the usage on stderr and exits 1. Because arguments
are scanned first, `llamactl get bogus --help` prints the usage on stdout and
exits 0; it still prints help rather than rejecting the unknown subcommand.
`get noderuns` is a separate listing. Once dispatch reaches the workload listing,
`get workloads` exits 0 even when a row reads `Unreachable`.

`describe workload` usage is `llamactl describe workload <name> [--json]`, and
`describe workloads` is accepted too. `runDescribe` takes the first two arguments
as kind and name, and `parseDescribeArgs` parses only what follows the name. It
reads `--json`, prints the usage on stdout with exit 0 for `-h` or `--help`, and
refuses anything else, including a second positional, with
`describe: unknown argument <arg>` on stderr and exit 1. Argument parsing runs
before the kind check. Thus `describe workload <name> --help` prints the usage
even when `<name>` does not exist. A bare `describe workload --help` reads
`--help` as the name and exits 1 with
`describe: workload manifest not found: <workloads-dir>/--help.yaml`.
`describe workload --json <name>` takes `--json` as the name and refuses `<name>`
with `describe: unknown argument <name>`; put the flag after the name. A missing
or unknown kind, or a missing name, prints the usage on stderr and exits 1. That
includes `llamactl describe --help`.

The manifest is `<name>.yaml` under `LLAMACTL_WORKLOADS_DIR`, or under `workloads`
in the llamactl home when the variable is unset. ModelHosts share that directory.
An absent file is refused as `describe: workload manifest not found: <path>`, with
the absolute path. A name that resolves outside the directory, such as
`describe workload sub/../../x`, is refused as
`describe: workload path escapes workloads dir: <path> not within <dir>`. A
manifest that fails schema parsing is refused with `describe: ` plus the parser
message.

When the live node query fails or misses its deadline, describe still exits 0 even
when the engine state cannot be learned. The failure appears as an `"error"` object
under `LiveStatus:` (`liveStatus` in --json), for example
`node '<node>' did not answer within <ms> ms`. --json prints
`{ manifest, liveStatus }` plus `qualificationStage` when flagged. A ModelHost
whose `spec.node` is not local also carries `controllerHistory`. An exit 0
therefore never proves the engine is down. Step 7's `LiveStatus` reading still
applies.

`extractGlobalFlags` removes `--node`, `--context` and `--cluster-config` before
either command runs. `--node` neither filters the rows nor is refused, and each
row is still queried on its manifest's `spec.node`.

### Arguments, output and refusals of server stop

Part of #522. Usage is `llamactl server stop [--name <workload>] [--grace=<s>]
[--json]`. `runStop`, `consumeStopArg` and `dispatchFailureLabel` in
`packages/cli/src/commands/server.ts` parse the arguments and print the result;
`resolveWorkloadName` in `packages/cli/src/commands/_workload-resolve.ts` picks
the workload when `--name` is omitted; `resolveEffectiveNodeName` and
`isLocalDispatch` in `packages/cli/src/dispatcher.ts` give the effective node
and decide local versus remote; the `serverStop` procedure and
`stopTransitionRefusal` in `packages/remote/src/router.ts` apply the residency
stop fence and the managed-owner refusals; `stopServer` and `StopServerResult`
in `packages/core/src/server.ts` verify the PID and send SIGTERM, then SIGKILL.
Coverage is `packages/cli/test/server.test.ts`. All were checked at a684ebfee.

Arguments are scanned left to right. The first bad one exits before the workload
is resolved or anything is dispatched. `--json` prints the result as JSON.
`--grace=<s>` takes whole seconds; the default is 5, and the CLI always sends
`graceSeconds`. Only the `=` form of `--grace` is read; `--grace 10` with a
space is refused as `Unknown flag: --grace`. An empty value, a non-integer such
as `--grace=1.5`, or a value outside 1 to 60 prints `server stop: --grace must
be between 1 and 60` on stderr and exits 1. The router's `serverStop` schema caps `graceSeconds`
at 60 too.

`--name <workload>` and `--name=<workload>` are both accepted. A missing or
empty value prints `server stop: --name requires a value` and exits 1. `--name`
takes the next argument as the name even when it starts with `--`, so in
`--name --json` the `--json` is read as the workload name. `-h` or `--help`
prints the whole `llamactl server` usage on stdout and exits 0. Any other `--`
flag prints `Unknown flag: <arg>` and exits 1. A positional argument prints
`Unexpected argument '<arg>'; use --name <workload>` and exits 1, so the old
positional form `server stop <name>` is refused.

The effective node is `--node`, else the context's `defaultNode`, else `local`.
Without `--name`, when the effective node is local (named `local`, or a node
whose endpoint is the in-process local endpoint), dispatch picks the single live
workload, or else the single known workload directory. Otherwise it exits 1 with
one of:

- `server stop: multiple workloads live (<names>); pass --name <workload>`
- `server stop: multiple workloads on this node (<names>); pass --name <workload>`
- `server stop: no live workloads; pass --name <workload>`

When the effective node (from `--node` or the context default) is not local, the
workload comes from this machine's manifest store, filtered by `spec.node`. No
assigned workload prints `server stop: no workloads assigned to node <node>; pass
--name <workload>`. More than one prints the `multiple workloads on this node
(<names>)` refusal.

When the `serverStop` call throws, the command exits 1 after printing
`server stop: call to 'local' failed: <message>` for local dispatch, or
`server stop: remote call to '<node>' failed: <message>` for a remote node. The
`<node>` in these lines is the `--node` value only. When the remote node comes
only from the context default, its name is empty and the label prints as
`remote call to ''`. A `--node` naming a node whose endpoint is the local
endpoint uses the local form `call to '<node>'`.

A successful stop prints `stopped pid=<pid>` on stdout, or `stopped pid=none`
when the record carried no PID, with a ` (SIGKILL)` suffix when SIGKILL was
issued. It exits 0.

A residency stop-fence refusal prints
`server stop: node <node> refused to stop <workload> (<reason>: <ids>); nothing
was stopped` on stderr and exits 1. The reasons are `LeasesActive`,
`DrainInProgress`, `SessionsActive` and `SessionsUnknown`; the `: <ids>` part is
dropped when there are no ids. Here `<node>` is the effective node: `--node`,
else the context `defaultNode`, else `local`. The overrides are
`llamactl residency release-session` and `llamactl residency force-unload`.

`--json` prints the `StopServerResult` on stdout: `stopped`, `pid` and `killed`,
plus `managedRefusal` or `refused` when set. `--json` exits 1 only when
`refused` is set.

Caveat: the text form reads only `pid`, `killed` and `refused`. Text mode still
exits 0 when `stopped` is false. It prints `stopped pid=<pid>` or `stopped
pid=none` all the same. That covers an unverifiable PID whose tracking is kept,
every managedRefusal, and the bare `stopped: false` transition refusal that
`stopTransitionRefusal` returns with no reason. The managed stop refusals are
`ManagedStopIntentRequired`, `ManagedStopGenerationUnverified`,
`ManagedStopReleaseUnverified`, `TransitionUnavailable` and `NodeBusy`. Only
`--json` shows these, so an exit 0 never proves the engine is gone. Confirm with
`llamactl server status` or the runbook's `describe workload` LiveStatus
reading.

### Arguments, output and refusals of server logs

Part of #522. `llamactl server logs [--name <workload>] [--follow|-f] [--lines=<N>]`
prints the tail of a workload's llama-server log. The CLI wiring is `runLogs`,
`consumeServerLogsArg`, `tailLocalLogs` and `tailRemoteLogs` in
`packages/cli/src/commands/server.ts`. The tail itself is `tailServerLog` in
`packages/core/src/serverLogs.ts`.

`--node` (or `-n`), `--context` and `--cluster-config` are global flags.
`extractGlobalFlags` in `packages/cli/src/dispatcher.ts` strips them before
`runLogs` reads argv, so `-n` here selects a node and never a line count. The
argv is read left to right and the first refusal wins. `--follow` or `-f` turns
on follow mode. `--name <workload>` and `--name=<workload>` name the workload. A
missing or empty value prints
`server logs: --name requires a value` and exits 1. The value after a spaced
`--name` is taken as is, so `--name --follow` names a workload called
`--follow`. Only the `=` form of `--lines` is read; `--lines 20` with a space is
refused as `Unknown flag: --lines`. The value is read with `Number.parseInt`, so
leading digits count: `--lines=12abc` reads as 12. An empty, non-numeric or
negative value prints `server logs: invalid --lines: <arg>` and exits 1. `-h` or
`--help` prints the whole `llamactl server` usage on stdout and exits 0, but only
when no earlier argument was refused. Any other argument starting with `--`
prints `Unknown flag: <flag>` with no `server logs:` prefix and exits 1. Any
other argument prints `Unexpected argument '<arg>'; use --name <workload>` and
exits 1. That covers a workload name given without `--name` and a single-dash
argument other than `-f` or `-h`. Every refusal goes to stderr before the log is
read.

Without `--name`, `resolveWorkloadName`
(`packages/cli/src/commands/_workload-resolve.ts`) picks the workload. A failure
prints `server logs: <message>` and exits 1. Locally, a single live workload
wins, then a single workload directory. The messages are
`no live workloads; pass --name <workload>`,
`multiple workloads live (<names>); pass --name <workload>` and
`multiple workloads on this node (<names>); pass --name <workload>`. Against a
remote node the name comes from this machine's manifest store, limited to
workloads whose `spec.node` is that node. An empty list prints
`no workloads assigned to node <node>; pass --name <workload>`.

Locally, the file is
`<LOCAL_AI_RUNTIME_DIR>/workloads/<workload>/llama-server.log` (`serverLogFile`
in `packages/core/src/serverLogs.ts`, `workloadRuntimeDir` in
`packages/core/src/workloadRuntime.ts`); the usage text calls it the server.log
file. Each line prints on stdout as is, with no prefix. Without `--follow` the
command prints the last N lines (default 50) and exits 0. A missing log file
prints nothing and exits 0, as does `--lines=0`. The backfill reads only the
final 1 MiB of the file (`SERVER_LOG_BACKFILL_WINDOW_BYTES`), so a line that
starts before that window is not replayed even when N would reach it.

With `--follow`, the command prints the backfill and then polls the file every
200 ms for appended bytes, printing each completed line. A partial last line
waits for its newline. A missing file is polled until it appears. A file that
shrinks (truncated or rotated) is read again from its start, and a file that
disappears is waited for. A line of more than 1,048,576 characters
(`SERVER_LOG_MAX_LINE_CHARS`) is dropped and never printed. SIGINT or SIGTERM
(Ctrl-C) stops the tail and the command exits 0.

When the dispatch is not local, the CLI subscribes to the agent's `serverLogs`
procedure (`packages/remote/src/router.ts`). That procedure runs the same
`tailServerLog` on the agent and streams each line, and the CLI prints the
lines the same way. The agent accepts `lines` only as an integer from 0 to
1000, so `--lines=1001` and above fail there. A failed subscription prints
`server logs: remote call to '<node>' failed: <message>` and exits 1. The label
uses only the `--node` value, so when the remote node comes only from the
context default, it prints as `remote call to ''`. A clean end of the stream
exits 0, and so does Ctrl-C in follow mode.

Coverage: `packages/cli/test/server.test.ts`,
`packages/core/test/serverLogs.test.ts` and
`packages/core/test/serverLogs-bounded-window.test.ts`.

## Download, checksum and rollback

`llamactl pull file <hf-repo> <gguf-file>` takes a plain HF repo id.
At this commit it does not pin a revision or verify checksums, and it
auto-runs a bench tune unless `--no-tune` is passed (or
`LLAMA_CPP_AUTO_TUNE_ON_PULL` is disabled). Use `--no-tune` outside a
window, or download the pinned revision manually.

Pinned revisions live in `packages/core/src/catalog.ts` comments.
Only `glm53-flash-a4e3s`, `deepseek41-flash-1017-ud-iq1s`,
`deepseek41-flash-1017-ud-iq1m` and `mimo26-flash-mopd-bpw25` use the
`<repo>-<owner>/<rev8>/...` models-root layout.

- `glm53-flash-aj-iq2xxs` uses its Z13 on-disk dir; no HF repo
  carries that name.
- `mimo26-flash-mopd-a4x` has a captured revision but a quant-dir-only
  rel.
- `deepseek41-flash-1017-gsq-rco-iq1m` and `mimo26-flash-mopd-bpw30`
  have no captured revision; pin them before download.

Procedure: download the pinned revision into the rel path, verify
each shard's sha256 against the HF LFS oid at that revision manually,
then change availability via the catalog-PR path above.

Rollback: delete partial shards and run the runbook exit step. A `pin`
override row is a routing lever: `catalogQualificationStages` applies its
stage, so pinning a rel to `experimental` keeps it out of alias,
advertised and fusion picks (it stays reachable only on an exact model
pin when no non-experimental candidate exists). A `freeze` row has no
runtime effect and is not a rollback lever. TTM/GTT kernel-parameter
rollback is not covered by repo code and is out of scope.

### What `llamactl pull` does with a candidate row

`llamactl pull file` and `llamactl pull candidate` run `hf download <repo> <file> [<mmproj>] --local-dir <target>` with `<target>` defaulting to `$LLAMA_CPP_MODELS/<repo-basename>` (`pullRepoFile`, `packages/core/src/pull.ts`), adding the `<mmproj>` argument when the repo's model info lists one, and the argv never carries `--revision`, so the fetch tracks the repo's current default head rather than the catalog row's pinned revision.

Every `.gguf` rel in the candidate set names only the first shard of its multi-part file — `...-00001-of-NNNNN.gguf` — and `llamactl pull` fetches the file it is given (plus the repo's mmproj file when its model info lists one), so pulling a candidate rel lands shard 1 alone; the remaining shards are not fetched.

`relFromRepoAndFile` (`packages/core/src/catalog.ts`) does not learn the `<repo>-<owner>/<rev8>/...` models-root layout, so `llamactl pull` cannot reproduce the catalog rel of `glm53-flash-a4e3s`, `deepseek41-flash-1017-ud-iq1s`, `deepseek41-flash-1017-ud-iq1m` or `mimo26-flash-mopd-bpw25` from a plain file argument.

A file argument that already contains `/` is kept as the rel verbatim — `UD-IQ1_S/X-00001-of-00005.gguf` stays `UD-IQ1_S/X-00001-of-00005.gguf` — while the download still targets `$LLAMA_CPP_MODELS/<repo-basename>` (`pullRepoFile`, `packages/core/src/pull.ts`).

`maybeTuneAfterPull` (`packages/core/src/autotune.ts`) runs the post-pull bench only when the file was absent before the pull — a re-pull skips with `Model was already on disk` — and only while `LLAMA_CPP_AUTO_TUNE_ON_PULL` is enabled, otherwise it skips with `LLAMA_CPP_AUTO_TUNE_ON_PULL=off`; `--no-tune` skips the call entirely (`packages/cli/src/commands/pull.ts`).

The bulk form `llamactl pull <hf-repo> [target-dir]` runs `hf download <repo> --local-dir <target>` through `pullRepo` (`packages/core/src/pull.ts`) with no auto-tune — the usage string says `(No auto-tune.)` — and `runPullRepo` (`packages/cli/src/commands/pull.ts`) invokes it in-process with no node-client dispatch, so the bulk pull never fans out to `--node`.

`llamactl pull candidate <hf-repo> [gguf-file] [profile]` auto-picks only when no file is given: it reads HF model-info, keeps the `eligibleGgufSiblings` set (`packages/core/src/discovery.ts`) — which drops mmproj sidecars, bf16/fp16/f16 directories and every `-NNNNN-of-NNNNN.gguf` shard — and walks the profile's quant ladder, while an explicit file argument short-circuits the HF lookup and is pulled verbatim with `source: "requested"` (`pickCandidateFile`, `packages/core/src/pull.ts`).

`packages/core/src/pull.ts` carries no checksum code — no `sha256`, no `createHash` — so `llamactl pull` stores whatever `hf download` writes without verifying it, and per-shard sha256 verification against the HF LFS oid stays the manual step above.

The `hf` binary resolves through `resolveHfBin` (`packages/core/src/pull.ts`): `LOCAL_AI_HF_BIN` wins when set, then `hf` or `huggingface-cli` on `PATH`, then the literal `hf`; the token resolves from `HF_TOKEN`, then `HUGGING_FACE_HUB_TOKEN`, then `$HF_HOME/token` (default `~/.cache/huggingface/token`).

### Reading `llamactl pull` output and refusals

Every success line goes to stdout (`packages/cli/src/commands/pull.ts`).
`llamactl pull file` prints `Pulled <rel> (wasMissing=<true|false>)`, with
`, mmproj=<mmproj>` added inside the parentheses when the repo's mmproj
sidecar was fetched along with the requested file. `llamactl pull candidate`
prints
`Pulled <rel> (source=<requested|picked>, profile=<profile>, wasMissing=<true|false>)`,
with the same optional `, mmproj=<mmproj>` part. The bulk form prints
`Pulled <repo> into <target>`, and only when `hf download` exited 0.

Unless `--no-tune` is given, a tune summary follows the `pull file` or
`pull candidate` line on the human-readable path (`printTuneSummary`,
`packages/cli/src/commands/pull.ts`). Its first line is either
`Auto-tuned <rel>: profile=<profile> gen_tps=<gen_ts> prompt_tps=<prompt_ts>`
for a preset bench that ran, or `Auto-tune skipped: <message>` for one that
did not. Its second line is either
`Auto vision bench: prompt_tps=<prompt_tps> gen_tps=<gen_tps> load_ms=<load_ms>`
or `Auto vision bench skipped: <message>`, and that second line is printed
only when the preset bench ran: a skipped preset prints its skip line alone
and never a vision line.

`<message>` is the reason `maybeTuneAfterPull` (`packages/core/src/autotune.ts`)
returns, and it checks the skip conditions in a fixed order:

- `Model was already on disk`, when the file existed before the pull;
- `LLAMA_CPP_AUTO_TUNE_ON_PULL=off`, when auto-tune is disabled in the environment;
- `llama-bench binary not found: <path>`, where `<path>` is `$LLAMA_CPP_BIN/llama-bench`;
- `Tuned launch profile already exists for <rel> (mode=<mode> ctx=<ctx> build=<build>)`, when this machine already has a tuned record for that rel, mode, ctx and build;
- the read-only residency gate's refusal, wired in as `launchRefusal: benchLaunchRefusal` (`packages/cli/src/commands/pull.ts`, `packages/cli/src/commands/bench.ts`);
- otherwise the bench error text, when the preset bench itself failed.

The binary check runs before the gate, so a missing `llama-bench` is reported
as `llama-bench binary not found: <path>` even while the exclusive group is
busy. The gate is consulted before the bench spawns, and the skip message is
the gate's refusal text verbatim, whichever refusal it is:

- `residency lifecycle refused <rel> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`
- `residency lifecycle refused <rel>: profile switch in flight on this node; retry after it settles`
- `residency lifecycle refused <rel>: store unavailable (<error>)`

The gate canonicalizes the rel under `LLAMA_CPP_MODELS` before the catalog
lookup (`benchLaunchGateRel`, `packages/cli/src/commands/bench.ts`), so `<rel>`
can be spelled differently from the argument that was typed. This is the
pre-launch gate described in
[Residency states and exclusion](#residency-states-and-exclusion), and the
vision step consults that same gate after its own checks, so after a
successful preset `Auto vision bench skipped:` can carry the same refusal.

Argument refusals are usage messages, never partial work: an unknown argument
that starts with `--` prints the full usage on stderr and exits 1, and it does
not name the flag — the parser builds `Unknown flag: <arg>` and no path prints
it. A lone `--` is refused the same way, and any other argument that starts
with a single dash (except `-h`) is taken as a positional,
so `llamactl pull candidate <repo> -j` uses `-j` as the gguf-file, and a
trailing `-x` after both `pull file` positionals is ignored. `-h` or `--help`
prints the same usage on stdout and exits 0. A bare `llamactl pull` prints the
usage on stdout but exits 1, while `llamactl pull help` exits 0.

A missing positional exits 1 with its own one-line usage on stderr:
`Usage: llamactl pull file <hf-repo> <gguf-file> [--json] [--no-tune]`,
`Usage: llamactl pull candidate <hf-repo> [gguf-file] [profile] [--json] [--no-tune]`
and `Usage: llamactl pull <hf-repo> [target-dir] [--json]`. When no candidate
file resolves, `pull candidate` exits 1 with
`Unable to resolve a candidate file for <repo>` (`pullCandidate`,
`packages/core/src/pull.ts`) on stderr, or as `{"error": ...}` on stdout under
`--json`.

With a non-local `--node`, `pull file` and `pull candidate` are agent calls,
and a failed one prints `pull file: remote call to '<node>' failed: <message>`
or `pull candidate: remote call to '<node>' failed: <message>` and exits 1. A
failed remote auto-tune prints `autotune: remote call to '<node>' failed: <message>`,
but the pull still exits 0 with no tune lines, and `--json` reports
`"tune": null`. The bulk form never dispatches remotely.

When `hf download` exits non-zero, no auto-tune runs: `llamactl pull file`
exits 1 and prints nothing on stdout, and so does `pull candidate`; under
`--json` each prints the pull result with no `tune` key, and `hf`'s own stderr
has already streamed by then. The bulk form prints nothing on stdout without
`--json`, and with `--json` it always prints `{repo, target, code}`. With
`--json`, a successful `pull file` or `pull candidate` prints the pull result
plus a `tune` key — `{ ...result, tune }` — and `tune` is `null` under
`--no-tune`; the JSON also carries `qualificationStage` for an experimental or
degraded rel as described below.

Part of #518: `pull file` and `pull candidate` look up the rel the pull
reports, verbatim, through `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`): catalog stage, then `applied`, then
`pin` rows. For an experimental or degraded rel, text output prints
`qualification=<stage>` right after the `Pulled <rel>` line and before the tune
summary, and `--json` adds `qualificationStage` next to `tune`. Other stages,
failed pulls and candidate errors are unchanged. The stage is read from this
machine's catalog and overrides file even with `--node`, and the signal never
changes the pull, the auto-tune or the exit code. The bulk form is never
flagged, since it reports no rel.

Child output never lands on stdout: `forwardStream`
(`packages/cli/src/commands/pull.ts`) writes the `$ hf download ...` start
line, `hf`'s own lines, and the `-- profile=<profile> --` bench progress lines
to stderr, so `--json` leaves stdout with a single JSON summary.

### Rolling back a promotion or a pulled candidate

A promotion is one row in one file, and a rollback is one more write to
that row. There is no history to rewind.

`llamactl catalog promote <profile> <best|vision|balanced|fast> <rel-or-alias>`
(`packages/cli/src/commands/catalog.ts`) writes the preset-override row
and prints `Promoted <rel>`, then `profile=<profile> preset=<preset>`. The
row is written before either line, so both lines mean the write landed.

A target that ends in `.gguf` or contains `/` is kept verbatim, and
nothing checks that it is in the catalog or on disk. Any other target
goes through `resolveTarget`, and one that does not resolve is refused
with `Unknown model target: <arg>`. The two other refusals are
`Unknown profile: <profile>` and
`Unknown preset: <preset> (expected best|vision|balanced|fast)`. Fewer
than three arguments prints the promote usage on stderr and exits 1;
`-h`/`--help` prints the same usage and exits 0 once three arguments are
present. An experimental rel is refused too: `writePresetOverride`
throws `ExperimentalPresetPromotionError` before it touches the file, and
`catalog promote` prints `catalog promote: <refusal>` on stderr and exits 1
(see [Qualification and promotion](#qualification-and-promotion)).

With `--node` the row is written on that node through the `promote`
procedure, and a failure prints
`promote: remote call to '<node>' failed: <message>` and exits 1 — the
local file is never touched.

The rows live in `LOCAL_AI_PRESET_OVERRIDES_FILE`, which defaults to
`preset-overrides.tsv` under the runtime dir (`packages/core/src/env.ts`).
The column layout is in [tsv-schemas.md](tsv-schemas.md).

`writePresetOverride` (`packages/core/src/presets.ts`) keeps one row per
`(profile, preset)`: it removes the matching row and appends the new row
at the end of the file. It also drops `#` comments and malformed rows,
because it rewrites only the rows `readPresetOverrides` parsed — a file
with hand-written comments loses them on the first promote. `updated_at`
is local time with a numeric offset such as `+0000`, with no colon in the
offset.

There is no row history, so rolling a slot back means re-running
`catalog promote` with the previous rel. That writes a new row with a new
`updated_at`; it is a re-promotion, not a revert.

`llamactl catalog promotions` prints the current state, one
`profile=<profile> preset=<preset> model=<rel> updated_at=<updated_at>`
line per row (`formatPromotionsList`). With no rows it prints
`No preset promotions recorded` and exits 1, so an empty promotion list
is a non-zero exit by design.

On the local node, `catalog promotions` also flags a row whose rel's
routing stage is `experimental` or `degraded` (Part of #518): the line
ends with ` qualification=experimental` or ` qualification=degraded`.
The CLI passes the `catalogQualificationStages` map
(`packages/core/src/workloadRuntime.ts`) to `formatPromotionsList`. The
stage is the catalog row's `qualification.stage`, replaced by an
`applied` row and then by a `pin` row in the qualification overrides
file. An `experimental` promotion is inert, because `resolvePreset`
skips it and reports it on `skippedExperimental`; a `degraded` one is
still served, but demoted. Any other stage, or a rel with no stage,
prints the unflagged line. The suffix is an operator signal only and
never changes resolution. With `--node <name>` naming a remote node,
the rows come from that node's `promotions` query
(`packages/remote/src/router.ts`) and print without the suffix, because
the stage map is node-local.

The CLI has no `unpromote` verb. A row is removed by one of three levers:
the `promoteDelete` procedure (`packages/remote/src/router.ts`), the MCP
tool `llamactl.catalog.promoteDelete`
(`packages/mcp/src/tools/mutations.ts`), and the Ops Chat tool of the
same name at tier `mutation-destructive`
(`packages/remote/src/ops-chat/dispatch.ts`).

The MCP tool accepts `dryRun: true`, which previews
`would remove (<profile>, <preset>) → <rel>`, or
`no promotion found for (<profile>, <preset>) — no-op` when there is no
row. A wet call returns `ok`, `removed` and the remaining `promotions`.
Underneath, `deletePresetOverride` reports a no-op as `removed: false`
and deletes the file when the last row goes. Another way out: pinning the
rel `experimental` leaves the row on disk, but `resolvePreset` skips it and
falls through to the next layer, reporting the skip on
`skippedExperimental`. That does not help when the row's rel is also the
builtin default, because the builtin is returned even when it is pinned
experimental (see
[Qualification and promotion](#qualification-and-promotion)).

`llamactl uninstall <rel> [--force]` (`packages/core/src/uninstall.ts`,
`packages/cli/src/commands/uninstall.ts`) does three things, in order:

1. Removes the rel's file.
2. Deletes the rel's first path segment, `<repo-dir>`, with `rm -rf` when
   no `.gguf` other than an `mmproj` file sits directly in that dir. The
   check reads one level only.
3. Prunes bench and custom-catalog rows for the rel.

The z13 rows are `scope: candidate`, so `--force` is not needed to
uninstall them.

Both surprises below come from that dir sweep reading exactly one level.

A candidate rel names only shard 1. With a flat `<repo-dir>/<file>`
layout the other shards keep the dir in place, so shards 2..N stay on
disk and must be deleted by hand.

With the nested `<repo>-<owner>/<rev8>/...` layout the top-level dir
holds only the revision dir, which is never a `.gguf`, so uninstall deletes
every revision and quant dir under it. Uninstalling
`deepseek41-flash-1017-ud-iq1s` therefore also deletes the shards of
`deepseek41-flash-1017-ud-iq1m`. Operator guidance: delete the shards of
the nested rows by hand rather than with `uninstall`.

Only `--force` also prunes the preset-override rows whose rel matches, and
it reports `pruned promotion overrides for <rel>`. Without it those rows
survive and still name the removed rel, so `catalog promotions` keeps
listing a rel that is no longer on disk.

### What `llamactl uninstall` prints and refuses

Part of #522. On success `llamactl uninstall <rel> [--force]`
(`packages/cli/src/commands/uninstall.ts`) prints one line per action on
stdout and exits 0. On refusal it prints the report's `error` on stderr and
returns the report's `code`, which is 1 for every refusal below, and no
action line is printed — the two outputs never mix.

The argv scan (`parseUninstallArgs`,
`packages/cli/src/commands/uninstall.ts`) walks the arguments left to right,
so an earlier bad argument wins: `-f`/`--force` sets force, and `-h`/`--help`
prints the usage on stdout and exits 0. Any other argument that starts with
`-` — a bare `--` too — prints `Unknown flag: <arg>` on stderr and exits 1.
A second positional prints `Unexpected extra argument: <arg>` on stderr and
exits 1. With no rel the usage is printed on stdout and the command exits 1,
so help and a bare `llamactl uninstall` differ only in the exit code.

Every refusal comes from `uninstall` (`packages/core/src/uninstall.ts`) and
runs before any disk write, so a refusal leaves the model file, the repo
dir, the bench files and the catalog untouched. A rel must name a directory
and a file: when the first `/` sits at index 0, is the last character, or is
absent, the error is
`Expected rel of form <repo-dir>/<file.gguf>, got: <rel>`. There is no
`.gguf` suffix check, so `Repo/prompt.bin` clears this gate and is judged by
the two checks below.

Next the rel is resolved under `LLAMA_CPP_MODELS`, and one that lands outside
that root is refused with `Invalid rel: path traversal not allowed` —
`sub/../../x.gguf` is refused even when the file it points at exists. Then a
rel that is in no catalog row and has no file on disk is refused with
`No catalog entry and no file on disk for <rel>`.

The last check is the scope guard: a catalog row — builtin or custom —
carrying any scope other than `candidate` is refused unless `--force` was
given, with `Refusing to uninstall <rel>: scope=<scope> (use --force to
override)`. The rule is that comparison, not a list; the non-candidate
builtin scopes today are `balanced`, `compact`, `compact-fit-16g`, `fast`,
`legacy-balanced` and `quality`, and a custom row is held to its own scope
string the same way. An on-disk rel with no catalog row has no scope at all,
so nothing refuses it.

A success report starts with `Uninstalling <rel> (scope=<scope>,
force=<0|1>)`, where force prints as `1` or `0` and an on-disk rel with no
catalog row reports `scope=unknown`. Every line after it is indented.
`removed <models-root>/<rel>` prints only when the file was there, and it
carries the absolute path under `LLAMA_CPP_MODELS` rather than the bare rel.
`removed empty dir <models-root>/<repo-dir> (including mmproj + hf cache)`
is also an absolute path, and it prints only when the dir is really gone:
the sweep that decides it is a case-insensitive `.gguf` suffix check that
ignores names containing `mmproj`, a dir it cannot read is kept, and the
line follows a re-check that the dir is gone.

Then come the prune sweeps: `pruned bench profile rows for <rel>`,
`pruned bench history rows for <rel>`, `pruned vision bench rows for <rel>`
and `pruned custom catalog entries for <rel>`. Each one prints whenever its
file exists — `llama-bench-profiles.tsv`, `llama-bench-history.tsv` and
`bench-vision.tsv` under the runtime dir (`packages/core/src/bench/store.ts`)
and `LOCAL_AI_CUSTOM_CATALOG_FILE` — even when no row matched, because the
line reports the sweep rather than a match count; a file that is absent stays
silent. Each sweep drops the rows naming the rel, rewrites the rest without
blank lines, and deletes the file when nothing is left. Only under
`--force`, and only when the overrides file exists, can the line
`pruned promotion overrides for <rel>` follow; what survives without it is
covered by
[Rolling back a promotion or a pulled candidate](#rolling-back-a-promotion-or-a-pulled-candidate).

With `--node <name>` the CLI calls the `uninstall` procedure
(`packages/remote/src/router.ts`) instead. Its input requires a non-empty
`rel` (`rel: z.string().min(1)`) and takes an optional `force`, and it
returns the same report, so every refusal and every line above is the same
with the paths resolved on that node. A transport failure prints
`uninstall: remote call to '<node>' failed: <message>`
on stderr and exits 1.

### Qualification flags in catalog promote results

Part of #518. `llamactl catalog promote` prints a third line
`qualification=degraded` after `Promoted <rel>` and
`profile=<profile> preset=<preset>` when the promoted rel's routing
stage is `degraded`. The line comes from `promotedStageLine`
(`packages/cli/src/commands/catalog.ts`) and is written only after the
row write succeeded. Its stage comes from `catalogQualificationStages`
(`packages/core/src/workloadRuntime.ts`): the catalog stage, overlaid by
`applied` rows and then by `pin` rows. An experimental rel never reaches
the line, because `writePresetOverride` refuses it first. With `--node`
there is no third line, because the stage map is node-local. The
`llamactl catalog --help` subcommand listing — the catalog usage text —
describes the third line; `catalog promote -h`/`--help` still prints
only its one-line usage, as the rollback section says. The line is a
signal only and never changes resolution or the TSV row. It is distinct
from `catalog promotions`, which appends a ` qualification=<stage>`
suffix to the same row line.

`llamactl.catalog.promote` (`packages/mcp/src/tools/mutations.ts`) flags
its result rows through the same stage map. A dry run passes `prior` and
`next` through `withQualificationStage`
(`packages/mcp/src/tools/shared.ts`), so a refused experimental dry run
reports `refused` together with
`next.qualificationStage: "experimental"`. A wet success returns
`ok: true` and `promotions` in file order, passed through
`flagPromotionStages` (`packages/core/src/presets.ts`). It flags every
remaining row whose rel is experimental or degraded, not only the
promoted one. A wet refusal returns `ok: false` with `error` and no
flag.

`llamactl.catalog.promoteDelete` flags its dry-run `prior` the same way,
and its wet `promotions` go through `flagPromotionStages`; `removed` is
unchanged. Rows at any other stage, and rows whose rel has no stage, get
no key. `withQualificationStage` returns the row itself, while
`flagPromotionStages` returns a `{ ...row }` copy, so the JSON is
byte-identical.

The Ops Chat `llamactl.catalog.promote` and
`llamactl.catalog.promoteDelete`
(`packages/remote/src/ops-chat/dispatch.ts`) call the router's `promote`
and `promoteDelete` procedures (`packages/remote/src/router.ts`). The
procedures still return plain rows. The Ops Chat dispatch passes the wet
`promote` and `promoteDelete` rows through `flagPromotionStages`, so every
remaining experimental or degraded row is flagged, as in MCP. The
`wouldWrite` dry-run preview gains `qualificationStage` for an experimental
or degraded rel. The Ops Chat dry run does not refuse, unlike the MCP
`refused` field. `wouldRemove` is unchanged because it carries no rel. A wet
experimental promote still fails in the router. The flag never changes
resolution or the TSV. See the MCP promotions section for the read-surface
counterpart.

Covered by `packages/cli/test/catalog-promote-qualification.test.ts`,
`packages/mcp/test/catalog-promote-qualification-tool.test.ts` and
`packages/remote/test/ops-chat-catalog-promote-qualification.test.ts`.

## Z13 runtime arm benchmarks (November 8–10, 2026)

The [round 1 results](../bench-results/z13-runtime-arms-2026-11.json)
cover 30 runs, including failed starts and an aborted coding phase.
Each row identifies the archived `df-round1/results/<arm>/summary.json`
by SHA-256. Where coding ran, the row also identifies
`raw/coding-summary.json`, the harness and the expected fixture.
The sequential worker evaluation counts each task that passed both Bun
tests and type checking in the sandbox. Verified tasks/h equals 3600
times that count divided by the full coding phase wall time. Missing
measurements are null. A measured zero means no task passed.

Selected comparisons for #557 follow. Decode rates are median tokens/s
for nominal 2K prompt / 512 answer and 32K prompt / 256 answer.
D-O1.w3b and D-O2 lack server decode rates. Their 2K client samples
had answer length mismatches and are excluded. Memory is minimum
available system memory in GiB. Ready time starts at process spawn.
Restarts show successes over attempts. A dash means no measurement.

| Run           | Accepted | Tasks/h | Decode 2K / 32K | Free GiB | Ready s | Stability errors / requests | Restarts |
| ------------- | -------: | ------: | --------------: | -------: | ------: | --------------------------: | -------: |
| `G-V1`        |      0/3 |    0.00 |   29.01 / 27.13 |     7.90 |   47.30 |                        0/50 |      3/3 |
| `G-H1`        |      3/9 |   12.26 |   22.02 / 17.84 |    22.40 |   39.17 |                        0/50 |      3/3 |
| `G-V1.w2b`    |      3/9 |   13.33 |   30.52 / 28.94 |     7.40 |   44.10 |                        0/50 |      3/3 |
| `G-H1.w2b`    |      3/9 |   13.59 |   23.90 / 19.31 |    21.00 |   39.08 |                        0/50 |      3/3 |
| `G-H1-T03.w4` |      9/9 |   92.13 |   21.04 / 17.85 |    19.70 |   40.18 |                        0/10 |        — |
| `D-O1`        |        — |       — |           — / — |     3.80 |       — |                           — |        — |
| `D-O1.w3b`    |      0/9 |    0.00 |           — / — |     4.10 |  270.57 |                        0/50 |      3/3 |
| `D-O2`        |      3/9 |  137.90 |           — / — |     4.60 |  222.62 |                        0/50 |      0/1 |
| `D-O1-C00.w4` |      9/9 |  109.14 |   26.21 / 21.31 |     8.10 |   41.77 |                        0/50 |      3/3 |
| `D-O2-T00.w4` |      9/9 |  132.70 |   26.33 / 25.29 |     9.20 |   42.29 |                        0/10 |        — |
| `M-V1`        |      9/9 |  111.50 |   32.76 / 34.59 |    20.00 |   37.63 |                        0/50 |      3/3 |
| `M-V2`        |      9/9 |  100.34 |   27.69 / 31.37 |    23.00 |   40.18 |                        0/50 |      3/3 |
| `M-H1`        |      9/9 |  110.92 |   20.87 / 23.40 |    21.90 |   36.58 |                        0/50 |      3/3 |
| `M-V1-T06.w4` |      9/9 |  113.92 |   31.42 / 36.41 |    18.60 |   38.69 |                        0/10 |        — |

- GLM-5.3-Flash UD-IQ2_XXS loaded on stock HIP b12206 (G-H1).
  Halo Vulkan with MTP (G-V1) aborted coding after three consecutive
  errors. In W2b the primary `max` variant tied at 3/9 on both backends.
  The tuned HIP run used `low4k`, changing the request budget.
- DeepSeek V4.1 Flash 1017 ran on libosmos HIP with DSpark. The guard
  stopped UD-IQ1_M (D-O1) during cold start at 3.8 GiB available. The
  W3b retry passed zero tasks. UD-IQ1_S (D-O2) failed its restart.
  In W4 both quants passed 9/9 with `plain4k`. D-O2-T00 finished faster
  than D-O1-C00, with fewer stability requests and no restart sample.
- MiMo V2.6 Flash BPW2.5 with DFlash passed 9/9 on halo Vulkan (M-V1),
  stock Vulkan (M-V2) and HIP (M-H1). The small M-V1 lead over M-H1
  does not establish a meaningful advantage. M-V1-T06 used variant `a`.

Compare like request variants and harness revisions only. The primary
column for W2b excludes secondary request variants. The archive marks
W2b, W3b and W4 with `raw/oom-guard.disabled`. Each of the three tuned
template runs (G-H1-T03, D-O2-T00 and M-V1-T06) had ten error-free
stability requests and **no restart attempts**. These short screens
leave production reliability and promotion unproven. Keep the templates
disabled and use the separate promotion gates below.

## GLM-5.3-Flash z13 eval record

One row per GLM template arm; one column per promotion metric.

| arm                        | template                      | `firstAttemptSuccess` | `repairSuccess` | `toolCallCorrectness` | `structuredOutputValidity`   | `regression`  | `improvement` | `memoryStability` | `runtimeReliability` |
| -------------------------- | ----------------------------- | --------------------- | --------------- | --------------------- | ---------------------------- | ------------- | ------------- | ----------------- | -------------------- |
| `G2c8-incoai-dc77ff1c99ee` | `gufo-glm53-exp`              | `unavailable`         | `unavailable`   | `unavailable`         | `unavailable`                | `unavailable` | `unavailable` | `unavailable`     | `unavailable`        |
| `G-V1-e742170e08db`        | `llamacpp-glm53-vulkan-halo`  | `unavailable`         | `unavailable`   | `unavailable`         | `unavailable`                | `unavailable` | `unavailable` | `unavailable`     | `unavailable`        |
| `G-H1-cf34d311332e`        | `llamacpp-glm53-hip-b12206`   | `unavailable`         | `unavailable`   | `unavailable`         | `unavailable`                | `unavailable` | `unavailable` | `unavailable`     | `unavailable`        |
| `G-H1-T03`                 | `llamacpp-glm53-g-h1-t03-z13` | `unavailable`         | `unavailable`   | `unavailable`         | 10/10 screening, 3/4 archive | `unavailable` | `unavailable` | `unavailable`     | `unavailable`        |

Notes:

- Catalog row `glm53-flash-a4e3s` is `artifact-not-downloaded`; the
  catalog `glm53-flash-aj-iq2xxs` row backs the Gufo arm.
- Catalog row `glm53-flash-ud-iq2xxs` backs `llamacpp-glm53-hip-b12206` and
  `llamacpp-glm53-g-h1-t03-z13` by rel.
- The other three templates were outside the November 22 review trial. Their
  cells remain unavailable. Code review did not exercise model tool calls,
  repairs, or downstream code changes.

### Matched correctness review on November 22, 2026

On the same Z13, G-H1-T03 (llama.cpp HIP b12206, four UD-IQ2_XXS shards,
built-in MTP, one slot) ran first. After restoration, Qwen3.8-Flash-Next
(Gufo v0.26.0, UD-Q4_K_XL, three slots) ran the same cases. Calls were
serial and warm. The two arms used identical packets and request bodies
apart from the model alias, with low reasoning effort, temperature 0,
a 2,048-token output limit and a 95-second deadline. The GLM binary digest
was verified at launch. The Qwen window retained its binary digest and
used the previously recorded shard identities. [Trial results and provenance](../bench-results/z13-glm53-matched-review-2026-11-22.json)

| Measure                                  | G-H1-T03 | Qwen baseline |
| ---------------------------------------- | -------: | ------------: |
| Valid review output, screening           |    10/10 |         10/10 |
| Independently verified screening defects |      8/8 |           8/8 |
| Severity agreement on verified defects   |      2/8 |           2/8 |
| Screening p95                            |  20.82 s |       16.16 s |
| Valid review output, archived changes    |      3/4 |           1/4 |
| Defective archived changes diagnosed     |      0/2 |           0/2 |
| Serial time for four archived changes    | 161.05 s |      136.65 s |

The screening cases were part of harness development. Both arms returned
zero false findings on the two clean screening changes. On the harder
archive, GLM timed out on one defective change and produced an incorrect
finding on the other. Neither arm identified any of the four verified
defect mechanisms. The trial did not qualify GLM for the correctness-review
role. The table reports structured-output validity separately for each cohort.

GLM reached its expected alias in 42 seconds. Across 107 samples, GTT
peaked at 100.58 GiB, available memory reached a minimum of 19.56 GiB and
free swap reached a minimum of 7.90 GiB. The operator restored the previous
Gufo workload and verified its original digest, alias and a working
completion. These observations describe one maintenance window. The
promotion table keeps its stability and reliability grades unavailable.

### Capturing evidence for an arm

The synopsis is
`llamactl eval perf --url <http://...> --engine <llamacpp|omlx|gufo|kapitsa> --model <id>`,
followed by the optional flags
`[--suite perf-quick|perf-full] [--pid <n>] [--binary <path>] [--gguf <path>] [--hf-revision <rev>] [--quant <q>] [--ctx <n>] [--slots <n>] [--flags=<args>] [--db <path>] [--run-id <id>] [--launch]`.
Both are copied verbatim from the USAGE text (`USAGE`,
`packages/cli/src/commands/eval.ts`), and every valued flag in it is in
`VALUED_FLAGS` (`packages/cli/src/commands/eval-perf.ts`).

The command runs the perf suite against an engine that is already serving at
`--url`. Without `--launch` it never starts or stops the engine, so the operator runs it inside
the exclusive window after step 7 of the runbook. `--engine` defaults to
`llamacpp`. `--suite` defaults to `perf-quick`; the other choice is
`perf-full`. It reads `/v1/models` first, and when `--model` is not listed it
exits 1 with `engine at <url> is not serving '<model>' (serving: ...)`
(`runEvalPerf`, `packages/cli/src/commands/eval-perf.ts`). When that
`/v1/models` read fails, because the engine is unreachable, answers with an HTTP
error or returns a body that is not JSON, it exits 1 with `eval perf: could not
list the models served at <url>: <error>` before any suite step runs and without
opening the perf store (`runEvalPerf`, `packages/cli/src/commands/eval-perf.ts`).

Rows go to `perf.sqlite` under `eval/` in the llamactl home, which is
`$DEV_STORAGE` or `~/.llamactl` (`defaultPerfDbPath`,
`packages/cli/src/commands/bench-schedule.ts`), or to `--db`. It is
the same `perf.sqlite` as `bench schedule` suites. The run prints
`run_id: <id>` and then a `| metric | status | value | reason |` table
(`runEvalPerf` and `printPerfTable`,
`packages/cli/src/commands/eval-perf.ts`). `--run-id <id>` overrides the
id; otherwise it is generated from the model and the run timestamp.

Part of #521. Reusing that id for the same model is refused with `eval perf: run '<id>'
already has perf rows for model '<model>' in <db>; pass a new --run-id`
before provenance is collected or the suite runs (`existingRunRefusal`,
`packages/cli/src/commands/eval-perf.ts`); rows other models hold under the
same run id are kept, and the printed table lists only the `--model` rows.

Because host counters are read on this machine, `--pid` needs a loopback
`--url` (`resolveRunInput`, `packages/cli/src/commands/eval-perf.ts`). On Linux with `--pid`,
SSD read and write bytes come from `/proc/<pid>/io` and peak RSS comes from
`VmHWM` in `/proc/<pid>/status`. Without `--pid`, those counters are recorded
`unavailable` with a reason naming the unknown engine PID
(`createPerfHostReaders`, `packages/eval/src/perf/readers.ts`). On macOS the unknown-PID reason is
`engine PID unknown; proc_pid_rusage I/O and lifetime peak-footprint counters need the engine
process id`; on Linux it is `engine PID unknown; per-process I/O and VmHWM counters need the
engine process id`; platforms other than Linux and macOS record their no-reader platform reasons
whether or not `--pid` is given. With --launch, peak RSS is read from the launched engine instead; see Measured load with --launch. GTT comes from the GTT probe on
any loopback Linux run, with or without `--pid`
(`hostReaders`, `packages/cli/src/commands/eval-perf.ts`). On macOS with `--pid`,
`proc_pid_rusage` with flavor `RUSAGE_INFO_V2` fills `ri_diskio_bytesread` and
`ri_diskio_byteswritten`, and their per-sample deltas are the SSD read and write bytes
(`createPerfHostReaders`, `packages/eval/src/perf/readers.ts`, and
`defaultProcPidRusage`, `packages/eval/src/perf/darwin-rusage.ts`).
On macOS with `--pid`, `proc_pid_rusage` with flavor `RUSAGE_INFO_V4` fills
`ri_lifetime_max_phys_footprint`, and its value is the peak RSS
(`createPerfHostReaders`, `packages/eval/src/perf/readers.ts`).
GTT is Linux-only; on macOS it is recorded `unavailable` with a named reason
(`hostReaders`, `packages/cli/src/commands/eval-perf.ts`). On any other platform SSD I/O
records `per-process disk I/O counters are read from /proc/<pid>/io on Linux and
proc_pid_rusage on macOS; no I/O reader on <platform>`. With a non-loopback URL, every
host counter is recorded `unavailable`, with a reason naming the remote engine
(`remoteReasons`, `packages/cli/src/commands/eval-perf.ts`).

The 16 `PERF_METRIC_NAMES` (`packages/eval/src/perf/metrics.ts`) are
`load_cold_ms`, `load_warm_ms`, `prefill_4k_tps`, `prefill_16k_tps`,
`prefill_32k_tps`, `prefill_64k_tps`, `decode_tps`, `ttft_ms`,
`spec_acceptance`, `c1_tps`, `c2_tps`, `c4_tps`, `ssd_read_bytes`,
`ssd_write_bytes`, `peak_rss_bytes` and `peak_gtt_bytes`. `eval perf` records
perf metrics, not promotion metrics, so it does not fill the table above. The
promotion cells stay `unavailable` until promotion evidence is committed.

A stream that carries an engine error fails the step that sent it. When
a `/v1/completions` or `/v1/chat/completions` stream delivers a `data:`
chunk with a non-null `error` field, or a llama.cpp `error:` line, the
perf client (`readEventStream`, `packages/eval/src/perf/client.ts`)
stops reading the stream and throws `<path> stream error: <message>`.
Every metric of that step records `<metric> failed: <path> stream error:
<message>`, so one failed stream in a c2 or c4 burst makes that level
`unavailable` instead of recording the throughput of the streams that
survived.

`spec_acceptance` is accepted draft tokens divided by drafted tokens, read by
`normaliseAcceptance` (`packages/eval/src/perf/normalise.ts`) from
`llama.cpp` `timings.draft_n`/`draft_n_accepted`, then `usage.draft_tokens`/
`draft_tokens_accepted`, then `usage.gufo.*`, then `usage.kapitsa.*`. Zero
drafted tokens records `no draft tokens proposed`. An engine that reports more
accepted than drafted tokens records `unavailable` with
`engine reported <accepted> accepted draft tokens of <drafted> drafted; acceptance
cannot exceed 1`, and the ratio is never clamped to 1. A source whose drafted
count is negative or not an integer, that has no accepted count, or whose
accepted count is negative or not an integer gives no ratio, and the next
source is read. When no later source gives a ratio, `spec_acceptance` records
`unavailable` with the first such reason:
`engine reported <drafted> drafted tokens; a drafted token count must be a non-negative integer`,
`engine reported <drafted> drafted tokens but no accepted draft token count`,
or
`engine reported <accepted> accepted draft tokens of <drafted> drafted; an accepted draft token count must be a non-negative integer`.
A later source that reports zero drafted tokens or a ratio above 1 still
records that reason. A source that reports an accepted count but leaves its
drafted count absent or null also gives no ratio, the next source is read,
and when no later source gives a ratio it records `engine reported
<accepted> accepted draft tokens but no drafted token count`. A payload with
no numeric drafted count in any source and no accepted-only source records
`engine reports no draft acceptance`.

`decode_tps` needs at least 2 completion tokens from the decode stream
(`runDecodePhase`, `packages/eval/src/perf/runner.ts`). One generated token has
no inter-token interval, so an engine-reported rate for it is not a measurement.
When the stream's completion-token count is below 2 or not finite,
`decode_tps` records `unavailable` as `decode_tps needs at least 2 completion
tokens; the decode stream produced <n>`, and the engine's rate is not stored.
`ttft_ms` and `spec_acceptance` are still read from the same stream.

`decode_tps` is read by `normaliseDecodeTps` (`packages/eval/src/perf/normalise.ts`) from llama.cpp `timings.predicted_per_second`, then `usage.completion_tokens_per_second`, then `usage.completion_tokens` divided by `usage.gufo.decode_ms`. The first source that gives a positive rate is stored. A rate field that is present but is not a positive number gives no rate, and the next source is read. A present `usage.gufo.decode_ms` whose value or `usage.completion_tokens` is missing or not a positive number gives no rate either. When no source gives a rate, `decode_tps` records `unavailable` with the first such reason: `engine reported <field> <value>; a decode rate must be a positive number` or `engine reported usage.gufo.decode_ms <ms> and usage.completion_tokens <tokens>; deriving a decode rate needs both to be positive numbers`, where a missing value reads `absent`. A positive `usage.completion_tokens` that is not a whole number, or that is too large to be exact, gives no rate either and records `engine reported usage.completion_tokens <tokens>; deriving a decode rate needs a positive integer completion token count`. Prefill rates apply the same rule to `usage.prompt_tokens` with `usage.gufo.prefill_ms`, recording `engine reported usage.prompt_tokens <tokens>; deriving a prefill rate needs a positive integer prompt token count`, and to the prompt-token count of the time-to-first-token fallback, recording `time to first token <ms> ms for <tokens> prompt tokens; deriving a prefill rate needs a positive integer prompt token count`. A payload with no rate field and no `usage.gufo.decode_ms` records `engine reports no decode rate`; a field whose value is null counts as missing.

`--binary` gives the engine version, the engine commit and the `binary_sha256`.
A `--version` line of `version: 0 (unknown)`, which llama.cpp prints for a build without git metadata, records `engine_version` null with the reason "engine --version reported version 0, the placeholder llama.cpp prints for a build without git metadata" instead of the placeholder `0`.
`--gguf` gives `gguf_sha256`. `hf_revision` is derived from an HF
`snapshots/<rev>/` path unless `--hf-revision` is given. `--hf-revision` must
be a 40-character lowercase hex commit hash, the same check
`bench schedule add` applies; any other value is refused before the engine is
contacted. `--quant`, `--ctx`
and `--flags` fill their fields. Each `PROVENANCE_UNAVAILABLE_FIELDS` field
(`packages/eval/src/matrix/types.ts`) — `engine_version`,
`engine_commit`, `binary_sha256`, `gguf_sha256`, `hf_revision`, `quant`, `ctx` and `flags` — is either a value or null with a reason in `provenance.unavailable`.
For example, "gguf path is not under an HF snapshots/<rev>/ directory"
(`collectHfRevision`, `packages/eval/src/perf/provenance.ts`). `gguf_sha256` hashes only the
file passed as `--gguf`. Per-shard verification against the HF LFS oid stays
the manual step in
[Download, checksum and rollback](#download-checksum-and-rollback). Without `--flags`, `flags` is recorded null with the reason "no --flags given; the launch flags of the engine at <url> are not known".

`gufo` and `kapitsa` are external-only eval engines (`isExternalOnlyEngine`,
`packages/eval/src/matrix/types.ts`). Eval never boots them; the matrix
lifecycle refuses with "... run the server externally"
(`buildBootCommandForModelSpec` and `ensureModelServing`,
`packages/eval/src/matrix/lifecycle.ts`). The `gufo-glm53-exp`
template is a `ModelHost` with `engine: llamacpp`, not the `gufo` engine.

### Context size declared in --flags

Part of #521. The `--flags` list is recorded as provenance `flags` (see
Capturing evidence for an arm), and without a launch, the declared serving
engine's context size is read from it the same way matrix provenance reads a
ModelSpec's flags. Without `--launch`, `eval perf` reads a context size from
`--flags` for the `llamacpp` and `gufo` engines only; `omlx` and `kapitsa`
flags are never parsed for a context size. The size is the last
`--ctx-size N`, `--ctx-size=N` or `-c N` occurrence, and only positive values
count, so `-c 0` declares none and no earlier value fills in (`lastCtxSize`,
`packages/eval/src/matrix/runner.ts`). A `--ctx` that disagrees is refused
with
`--ctx <n> disagrees with the context size <m> that --flags declares (--ctx-size/-c); pass one context size`,
printed as `eval perf: <message>` with exit 1 before the engine is contacted
and before a perf store is opened; an equal `--ctx` is accepted
(`flagsCtx` and `resolveRunInput`, `packages/cli/src/commands/eval-perf.ts`).
Without `--ctx`, that declared size fills provenance `ctx` and is the suite's
model context, the value prefill then runs against. `--launch` keeps its own
`--ctx cannot be combined with --launch` refusal (see Measured load with
--launch).

Coverage: `packages/cli/test/eval-perf-flags-ctx.test.ts` and
`packages/core/test/docs/dynamic-fleet-models/521-eval-perf-flags-ctx.test.ts`.

### Reason cells in the eval perf table

`printPerfTable` (`packages/cli/src/commands/eval-perf.ts`, Part of #521,
PR #1134) passes each row's metric name and reason through `mdCell`
(`packages/eval/src/matrix/md-cell.ts`, exported from `@llamactl/eval`)
before it writes the `| metric | status | value | reason |` row. The status
and value cells are written as they are: status is `ok` or `unavailable`,
and value is a number or `unavailable`.

`mdCell` first folds every line break (CR/LF, CR or LF) and the spaces or
tabs around it into one space. It then doubles each backslash and escapes
each pipe as `\|`. Because folding runs first, CR/LF bytes are never
escaped. A multi-line HTTP error body in a reason therefore stays on one
table row of four cells.

Escaping is display-only. `runEvalPerf` stores the rows before it prints
them (via `listPerfRuns`, `packages/eval/src/matrix/store.ts`), so
`perf.sqlite` keeps the raw reason text. JSON output does not go through
it, and CSV output does not either.

Covered by `packages/cli/test/eval-perf-table-md-cell.test.ts` and
`packages/eval/test/md-cell-escaping.test.ts`.

### Flag refusals for eval perf

Flags are given as `--flag value` or `--flag=value`. Every refusal below
prints `eval perf: <message>` on stderr and exits 1 (`parsePerfArgv`,
`parseSingleArg` and `fail`, `packages/cli/src/commands/eval-perf.ts`).

An unknown flag refuses with `eval perf: unknown flag '<arg>'`, so a
mistyped flag never starts a suite. A bare argument refuses with
`eval perf: unexpected argument '<arg>'`; `eval perf` takes no positional
input. Giving the boolean a value refuses with
`eval perf: --launch takes no value`: `--launch=1` is a refusal, not a
truthy value.

A valued flag given twice refuses with
`eval perf: <flag> given more than once`, and a repeated boolean refuses
with `eval perf: --launch given more than once`, so a later flag never
silently overrides an earlier one.

A valued flag with no value refuses with
`eval perf: missing value for <flag>`, and so does one whose next token
starts with `--` (`takeSeparateValue`). For example, `--quant --launch`
refuses instead of taking `--launch` as the quant label. To pass launch
flags that start with `--`, use the inline form, e.g.
`--flags=--ctx-size 4096`. A separate value that starts with a single `-`
is still taken as the value: `--pid -5` reaches the positive-integer check
and refuses with `--pid must be a positive integer`.

A blank or whitespace-only value for `--binary`, `--db`, `--gguf`,
`--quant` or `--run-id` (`NON_BLANK_VALUE_FLAGS`, `isMissingValue`) also
refuses with `missing value for <flag>`, because nothing validates them
later: a blank `--db` would open an anonymous temp store, and a blank
`--run-id` would store a run that no perf diff can address. The other
valued flags refuse an empty value with their own message. `--flags=`
stays an explicit empty launch-flag list, recorded as `flags: []` rather
than null.

`runEvalPerf` parses the argv first (`parsePerfArgv`) and then checks the
parsed values (`resolveRunInput`, which owns the
`--pid must be a positive integer` refusal), and both refusals return
before it builds the engine client, reads `/v1/models` or opens the perf
store. So every refusal here happens before the engine is contacted and
before a perf store is opened.

Coverage: `packages/cli/test/eval-perf-strict-flags.test.ts`. `perf-diff`
applies the same contract with its own `perf-diff:` prefix, see
[Comparing perf runs for an arm](#comparing-perf-runs-for-an-arm).

### Eval run, report and leaderboard arguments and output

`runEval` (`packages/cli/src/commands/eval.ts`) dispatches on the first
argument: `run`, `report`, `leaderboard`, `perf` and `perf-diff`. Typed
with no subcommand it prints the eval usage on stdout and exits 1.
`help`, `-h` or `--help` prints the same usage on stdout and exits 0.
Any other subcommand prints `Unknown eval subcommand: <subcommand>`, a
blank line, then the usage, all on stderr, and exits 1. None of these
carries a prefix, unlike the strict parser described in
[Flag refusals for eval perf](#flag-refusals-for-eval-perf).

`eval run <model>` takes the model as its first argument, and nothing
else is positional (`runEvalRun`). With no model it writes the full eval
usage to stderr and exits 1. Flags are read only after the model, so a
second positional is neither a model nor a flag. `--url` and `--ub` take
their value in the `--flag value` or `--flag=value` form
(`parseEvalRunFlags`); every other token prints `Unknown flag: <arg>` on
stderr with no prefix and exits 1. The first bad token wins, so
`eval run <model> --typo --help` refuses instead of printing help.

Neither valued flag validates what it was given. `--url` takes the next
token verbatim, even one that starts with `--`, and never checks that it
is a URL. A `--url` with no value, or `--url=` with an empty value, reads
as no remote and falls back to a local spawn. Any `--ub` value other
than `256` runs at 512, including a missing value: `--ub=25`, `--ub 256k`
and a bare `--ub` all run the 512 unit budget. `--all` runs 256 and then
512, in that order, in one run directory. `-h` and `--help` after the
model print the usage on stdout and exit 0, while `eval run --help` reads
`--help` as the model and never reaches that branch.

`--node` is not an eval flag. `extractGlobalFlags`
(`packages/cli/src/dispatcher.ts`) plucks `--node` out of argv in both
the spaced and the `=` form before eval sees anything, but `-n` only in
the spaced form: `splitEqFlag` splits on `=` only for arguments that
start with `--`. `-n=<name>` therefore reaches `eval run`, which refuses
it after the model with `Unknown flag: -n=<name>` and exits 1. When a
global flag does name a node, `eval run` never dispatches to it: the run happens in the local
CLI process and the node name is only a label stamped on the leaderboard
row, `local` when unset. `eval leaderboard --node <name>` is not a filter
either, for the same reason: it lists every node. Only
`llamactl eval leaderboard -- --node <name>` filters, because the global
scan stops at `--` and passes the rest through untouched.

A local run launches inside the exclusive window, so the refusals in
`runEvalRun` happen in a fixed order:

1. The residency pre-launch gate, the `eval run: <refusal>` line of
   step 8 of the runbook. It only reads the residency store, so it runs
   before any filesystem write. After the residency pre-launch gate and
   before `$DEV_STORAGE` is read, a local run refuses when any of
   `LLAMA_ARG_MODEL_URL`, `LLAMA_ARG_HF_REPO` or `LLAMA_ARG_DOCKER_REPO` is
   non-empty: it prints `eval run: <name> is set in the environment; the
sandbox llama-server would take its model from it instead of the rel the
#517 exclusive residency-group gate checks` on stderr and exits 1 without
   echoing the value or creating `$DEV_STORAGE/eval`; empty values,
   `LLAMA_ARG_MODEL`, `LLAMA_ARG_HF_FILE` and `--url` runs are not refused.
2. `$DEV_STORAGE` must be set. Unset, it throws the verbatim message
   `DEV_STORAGE is not set; run eval "$(bun packages/cli/src/bin.ts env --eval)" first`.
   Neither `runEval` nor `main` in `packages/cli/src/bin.ts` catches it,
   so the CLI exits non-zero with the unhandled error.
3. `$DEV_STORAGE/eval/<run-ts>/` is created and `leaderboard.sqlite` is
   opened read-write, which creates the file when none existed.
4. For a local run only, in this order: `LLAMA_CPP_MODELS is not set`
   (thrown), then `missing model: <path>` when the resolved file does not
   exist (exit 1), then `LLAMA_CPP_BIN is not set` (exit 1). A `--url`
   run skips all three because it spawns nothing.

A run refused at step 4 leaves an empty run directory behind, plus a new
empty `leaderboard.sqlite` when none existed. While that file holds no
table, `eval leaderboard` and `eval report` fail with
`attempt to write a readonly database`: both open it read-only and
`queryRows` (`packages/eval/src/store/sqlite.ts`) begins with
`CREATE TABLE IF NOT EXISTS`, which a read-only connection cannot run.
It clears once any run reaches its first row write. With no file at all
they fail with `unable to open database file`.

Per unit budget, a local run spawns `$LLAMA_CPP_BIN/llama-server` on port
18181 with a 20480 context, logging to `server-ub<ub>.log` in the run
directory, and stops the server afterwards even when a sub-bench throws.
The four sub-benches then run in order: throughput, tool calling, context
retrieval, JSON output. Their result is one row upserted keyed on
`(model, node, ub)`, so re-running the same model, node and unit budget
replaces the row instead of adding another.

Three things are written. `<model basename>-ub<ub>.json` in the run
directory holds the raw sub-bench output and the row. The card goes to
`docs/superpowers/specs/<YYYY-MM-DD>-model-eval-<model>.md`, a path
relative to the current directory, not to the repository, and that path
is what prints on stdout. `<YYYY-MM-DD>` is the UTC date of the run and
`<model>` is the model basename without `.gguf`. With `--all` the same
path prints twice and the 512 card replaces the 256 card, because both
unit budgets compute the same name from the same run timestamp. With
`--url` the card's source line reads `(remote: <url>)` where a GGUF path
would be.

`eval report <model>` (`runEvalReport`) rebuilds the card from the
leaderboard and never touches a server. With no model it exits 1 and
prints nothing. It opens `leaderboard.sqlite` read-only and takes the
highest-composite row for that model across every node and both unit
budgets. It still needs `LLAMA_CPP_MODELS` set, because the card's source
line is rebuilt from the model rel, and it does not check that the file
exists: a missing GGUF is reported as zero bytes. With no rows for the
model it still writes a card, with no sub-bench sections, and exits 0.
The card is dated today, not the date of the run it reports, so
regenerating it later writes a different file. Its context-retrieval
section is coarser than the run's: the 4096 depth repeats the 8k score,
and 16k falls back to the 8k score when the row's 16k score is null.

`eval leaderboard` (`runEvalLeaderboard`) prints a Markdown table with
the columns model, node, ub, throughput_tps, tool_call_score,
context_8k_score, context_16k_score, json_score, composite and asof, and
a null 16k score reads `n/a`. There is no `--json` output, and unknown
arguments are ignored rather than refused. The only other flag is
`--sort-by`: given `--sort-by <field>`, it accepts any of the eleven row
fields, including `ttft_ms`, which is stored but is not one of the
columns. Any other value, or a missing one, falls back to
composite. The order is always descending, then model, node and ub
ascending, so `--sort-by ttft_ms` lists the slowest rows first.

### Scheduled perf suites for an arm

A schedule is the recurring alternative to `eval perf` for an arm that is
already serving on an HTTP agent node. The `add` synopsis below is copied
verbatim from the USAGE text (`packages/cli/src/commands/bench-schedule.ts`):

```text
  llamactl bench schedule add <id> --node <node> --rel <rel>
      [--mode auto|text|vision] --every <duration>
      [--kind suite --suite <perf-quick|perf-full> [--engine <llamacpp|omlx|gufo|kapitsa>] [--slots <n>] [--quant <label>] [--ctx <n>] [--flags=<args>] [--hf-revision <rev>]]
```

So `llamactl bench schedule add <id> --node <node> --rel <rel>` takes an
optional `--mode`, and `--every <duration>` is required: without it the CLI
refuses with `--every is required` (`planAddArgs`,
`packages/cli/src/commands/bench-schedule.ts`).

```sh
llamactl bench schedule add glm53-gufo-perf --node <node> --rel <rel> \
  --every 6h --kind suite --suite perf-quick --engine gufo
```

`--engine` is accepted only with `--kind suite`; otherwise the CLI refuses with
`--engine is only valid when kind is 'suite'`, and the schedule schema
(`BenchScheduleSchema`, `packages/remote/src/bench/schedule.ts`) refuses the
same combination. A CLI `add` refuses an unknown engine id up front with
`unknown engine '<id>' (expected one of llamacpp, omlx, gufo, kapitsa)`
(`validateSuiteArgs`, `packages/cli/src/commands/bench-schedule.ts`); only a
schedule saved another way reaches the suite runner, where an unknown engine id
is refused before any endpoint work and lands in the schedule's `lastError`.
Separately, a suite schedule without `--engine`, including one saved before
#768, records `llamacpp` (`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`). At fire time the tick loop
forwards the schedule's engine to the suite runner (`runWithOutcome`,
`packages/remote/src/bench/scheduleLoop.ts`).

The node must be an HTTP agent, otherwise the run refuses with
`perf suite runs need an HTTP agent endpoint` (`defaultEndpoint`,
`packages/cli/src/commands/bench-schedule.ts`). The rel must already be listed in
the node's `/v1/models`, otherwise the run refuses with
`node '<node>' is not serving '<rel>' (serving: ...)` (`assertServesModel`,
`packages/cli/src/commands/bench-schedule.ts`): a schedule never starts or stops
the engine; if <rel> is not served when the tick fires, the run fails into
`lastError`, so for exclusive-group arms, schedule it to fire inside the
exclusive window.

Rows land in the same `perf.sqlite` as `llamactl eval perf` (`defaultPerfDbPath`,
`packages/cli/src/commands/bench-schedule.ts`), with run id
`<id>-<ISO timestamp>`. Provenance records the engine, while `engine_version`,
`engine_commit`, `binary_sha256`, `gguf_sha256`, `hf_revision`, `quant` and `ctx`
are recorded null unless the schedule declares them (see below), each with an
unavailable reason stating that scheduled suites reach <rel> through the agent
gateway. The launch `flags` are recorded null as well, with the reason `scheduled suites reach <rel> through the agent gateway; the engine launch flags are not known`. A schedule that declares `--flags=<args>` records that list instead (see Declared launch flags for a suite schedule). SSD I/O, peak RSS and GTT are recorded
`unavailable` with a reason naming the node. So an eval-record arm that needs
binary or GGUF provenance should use `llamactl eval perf` with `--binary` or
`--gguf` on the engine host instead. The provenance `host` is the machine running
`llamactl bench schedule run` or `kick`, not <node> (`collectEvalProvenance` with
`defaultProvenanceReaders`, `packages/eval/src/perf/provenance.ts`).

Note that schedules fire only while `llamactl bench schedule run` is alive;
`llamactl bench schedule kick` runs one tick now. As with `eval perf`, the
promotion cells stay `unavailable`.

### Concurrency slots for c2 and c4

`c1_tps` needs no slot count; `c2_tps` and `c4_tps` need the engine's
slot count (`CONCURRENCY_LEVELS`, `packages/eval/src/perf/metrics.ts`).
`llamactl eval perf` takes the count from `--slots <n>` when given.
Otherwise only the `llamacpp` engine (the `--engine` default) is probed
(`resolveSlots`, `packages/cli/src/commands/eval-perf.ts`): the command
reads `total_slots` from `GET <url>/props` with a 5-second timeout
(`probeEngineSlots`, `packages/eval/src/perf/client.ts`). The probe never
fails the run: an HTTP error, a fetch failure or a body without a
positive integer `total_slots` leaves the count unknown, and c2 and c4
are recorded `unavailable` with the probe's reason followed by `; pass
--slots <n> to measure c2/c4`. The probe's reason names the body's cause:
`returned a non-JSON body: <error>` when the body does not parse as JSON,
`carried no total_slots` when the field is absent or the body is not a
JSON object, and `carried total_slots <value>, not a positive integer`
with the JSON value it carried (such as `0`, `1.5` or `"4"`). For
`omlx`, `gufo` and `kapitsa` the
reason is `engine '<engine>' does not advertise a llama-server GET /props
slot count; pass --slots <n> to measure c2/c4`. With a known count below
a level, that level is recorded `unavailable` as `engine slots <n> <
concurrency <level>` (`runConcurrencyLevel`,
`packages/eval/src/perf/runner.ts`).

Every stream in a burst must produce tokens. A stream's count is its
`usage.completion_tokens`, or its count of content deltas when the
engine sends no usage or no `completion_tokens` in it that is a
non-negative safe integer: a fractional, negative, non-finite or
too-large count is ignored, so it can neither skew nor inflate the
level's throughput. The count is 0 for a response with no body
(`readEventStream`, `packages/eval/src/perf/client.ts`). When any stream
in a c1, c2 or c4 burst ends cleanly with zero or non-finite completion
tokens, the whole level is recorded `unavailable` as `<empty> of <level>
concurrent streams produced no completion tokens`
(`runConcurrencyLevel`, `packages/eval/src/perf/runner.ts`). The empty
streams are never averaged into the level's throughput: an empty stream
is a broken serving path, not slow throughput, so one empty stream makes
c2 or c4 `unavailable` rather than recording a low `c2_tps` or `c4_tps`.
The other levels and the decode metrics are still recorded. A burst
whose streams all produced tokens, but whose total tokens over elapsed
seconds is not a positive finite number (zero or negative elapsed
time), records `no measurable throughput`. These cases, the
content-delta fallback and the body-less response are pinned in
`packages/eval/test/perf/runner-concurrency-empty-stream.test.ts`, and
the whole-count rule in
`packages/eval/test/perf/client-stream-completion-count.test.ts`.

Without a declared count — that is, without `--slots`, scheduled suite
runs set no slot count: the agent gateway forwards only `/v1/*`, so the
engine's `/props` is unreachable, and c2 and c4 are recorded
`unavailable` with a reason naming the rel, the node and the gateway
(`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`). For c2/c4 evidence on an
arm, run `llamactl eval perf` against the engine's own URL with `--slots
<n>`, or with the default `llamacpp` engine so `/props` is probed.

A suite schedule can declare the slot count with `--slots <n>` on
`llamactl bench schedule add`: the CLI refuses it unless `--kind suite`
was given (`--slots is only valid when kind is 'suite'`) and refuses a
value that is not a positive integer (`--slots must be a positive
integer`) (`validateSlotsArg`, `packages/cli/src/commands/bench-schedule.ts`).
The tick loop forwards the count to the suite runner (`runWithOutcome`,
`packages/remote/src/bench/scheduleLoop.ts`), which passes it to the perf
suite as the slot count instead of the gateway reason. A declared count
below a concurrency level still records `engine slots <n> <
concurrency <level>` for that level (`runConcurrencyLevel`,
`packages/eval/src/perf/runner.ts`).

### Declared quant and context for a suite schedule

A suite schedule can declare the quant label with `--quant <label>` and
the context size with `--ctx <n>` on `llamactl bench schedule add`: the
CLI refuses either flag unless `--kind suite` was given
(`--quant is only valid when kind is 'suite'`,
`--ctx is only valid when kind is 'suite'`), refuses a blank or
malformed label (`--quant must be a non-blank quant label`) and refuses
a value that is not a positive integer (`--ctx must be a positive
integer`) (`validateProvenanceArgs`,
`packages/cli/src/commands/bench-schedule.ts`). The tick loop forwards
both to the suite runner (`runWithOutcome`,
`packages/remote/src/bench/scheduleLoop.ts`), which records them in perf
provenance (`collectEvalProvenance`,
`packages/eval/src/perf/provenance.ts`) instead of the gateway reasons;
a scheduled suite still records the gateway prefill reason for every
prefill size (`runPrefillSize`,
`packages/eval/src/perf/runner.ts`). So without a declared `--quant` or
`--ctx`, that field is recorded null with the gateway reason
(`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`).

### Declared launch flags for a suite schedule

A suite schedule can declare the engine launch flags with `--flags=<args>`
on `llamactl bench schedule add`: the CLI refuses the flag unless
`--kind suite` was given (`--flags is only valid when kind is 'suite'`)
and refuses a value that lists no flag (`--flags must list at least one
launch flag`) (`validateFlagsArg`,
`packages/cli/src/commands/bench-schedule.ts`). A space-separated `--flags`
value is refused when it starts with a dash (`--flags must be attached with
'=' when its value starts with '-'; use --flags="..."`, `parseAddArgs`,
`packages/cli/src/commands/bench-schedule.ts`), because a bare
`--flags -ngl 99` would otherwise read `-ngl` as the next token rather than
the flag value. The schedule schema
(`BenchScheduleSchema`, `packages/remote/src/bench/schedule.ts`) refuses
the same combination with `flags is only valid with kind 'suite'`. The
tick loop forwards the list to the suite runner (`runWithOutcome`,
`packages/remote/src/bench/scheduleLoop.ts`), which re-checks a list on a
schedule saved another way and refuses a malformed one naming the schedule
(`invalid flags for schedule '<id>' (expected a non-empty list of
launch-flag tokens)`) before any endpoint work
(`assertDeclaredLaunchFlags`,
`packages/cli/src/commands/bench-schedule.ts`), then records the list in
perf provenance (`collectEvalProvenance`,
`packages/eval/src/perf/provenance.ts`) instead of the gateway reason. So
without a declared `--flags`, `flags` is recorded null with the gateway
reason (`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`).

### Declared HF revision for a suite schedule

A suite schedule can declare the HF commit hash with `--hf-revision <rev>`
on `llamactl bench schedule add`: the CLI refuses the flag unless
`--kind suite` was given (`--hf-revision is only valid when kind is 'suite'`,
`validateHfRevisionArg`,
`packages/cli/src/commands/bench-schedule.ts`), and refuses a value that is
not a 40-character lowercase hex commit hash (`--hf-revision must be a
40-character lowercase hex commit hash`). The schedule schema
(`BenchScheduleSchema`, `packages/remote/src/bench/schedule.ts`) refuses
the same combination with `hfRevision is only valid with kind 'suite'`. The
tick loop forwards the hash to the suite runner (`runWithOutcome`,
`packages/remote/src/bench/scheduleLoop.ts`), which re-checks a value on a
schedule saved another way and refuses a malformed one naming the schedule
(`invalid hfRevision '<value>' for schedule '<id>' (expected a 40-character
lowercase hex commit hash)`) before any endpoint work
(`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`), then records the hash in
perf provenance (`collectEvalProvenance`,
`packages/eval/src/perf/provenance.ts`) instead of the gateway reason. So
without a declared `--hf-revision`, `hf_revision` is recorded null with the
gateway reason (`scheduled suites reach <rel> through the agent gateway; no GGUF path to derive an HF revision from`,
`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`).

### Listing suite schedules

`llamactl bench schedule list` and `llamactl bench schedule status` print
one row per schedule. Two columns show what a suite schedule records:
`KIND` and `DECLARED` (`ROW_HEADERS`,
`packages/cli/src/commands/bench-schedule.ts`). `KIND` is `preset` for a
bench-preset schedule and `suite:<suite>` for a suite schedule
(`scheduleKindCell`). `DECLARED` lists the suite fields the schedule
declares, in the order `engine`, `slots`, `quant`, `ctx`, `flags`,
`hfRevision`, each as `<field>=<value>` joined by commas. For flags the
value is the number of declared launch-flag tokens, not the tokens. A
preset schedule, or a suite schedule that declares none of them, shows `-`
(`declaredSuiteFieldsCell`). A field missing from `DECLARED` falls back as
described above: the engine records `llamacpp`, c2/c4 record unavailable
without a slot count, and quant, ctx, flags and hf_revision record null
with the gateway reason. `--json` still prints every stored field.

### Reading `bench schedule list` output and arguments

Part of #522. Dispatch and rendering live in
`packages/cli/src/commands/bench-schedule.ts`, the schedule store in
`packages/remote/src/bench/schedule.ts`, the control-plane procedure in
`packages/remote/src/router.ts`, and global-flag extraction in
`packages/cli/src/dispatcher.ts`. Coverage:
`packages/cli/test/bench-schedule.test.ts`.

`runBenchSchedule` handles dispatch. A bare `llamactl bench schedule`, or
`help`, `-h` or `--help` as the subcommand, prints the usage on stdout and
exits 0. This check comes first, so `llamactl bench schedule --help` exits 0
even when a global flag is given. A subcommand outside `add`, `kick`, `list`,
`rm`, `run`, `start`, `status`, `stop` and `toggle` prints
`Unknown bench schedule subcommand: <subcommand>`, a blank line, then the
usage, all on stderr, and exits 1. That check runs before the global-flag
refusals.

`extractGlobalFlags` strips `--node`, `-n`, `--context` and
`--cluster-config` wherever they sit in the bench schedule argv.
`refuseUnsupportedGlobals` then checks `--context` first, `--cluster-config`
second and `--node` third. The first match prints alone on stderr and exits 1:

- `bench schedule: --context is not supported; schedules are stored on the control plane and resolve their node from the current config when they fire`
- `bench schedule: --cluster-config is not supported; set LLAMACTL_CONFIG instead`
- ``bench schedule list: --node is only accepted by `bench schedule add` ``

`-n` counts as `--node`. Because these checks run before `list` parses its own
arguments, `llamactl bench schedule list --help --node x` is refused rather
than printing help.

`parseJsonArgs` implements the usage `llamactl bench schedule list [--json]`.
Arguments are scanned left to right, and the first decision wins: `--json`
selects JSON; `-h` or `--help` prints the usage on stdout and exits 0;
anything else, including a positional argument, prints
`Unknown flag: <arg>` on stderr with no `bench schedule list:` prefix and
exits 1. So `llamactl bench schedule list --bogus --help` refuses, while
`llamactl bench schedule list --help --bogus` prints help.

`list` reads through the router's `benchScheduleList` procedure, which is
`loadSchedules`. A missing `bench-schedules.yaml` reads as no schedules. As
in the rm/toggle section below, that file lives under the llamactl home, or at
`LLAMACTL_BENCH_SCHEDULES` when that environment variable is set. Rows print
in store order, and `add` appends.

With no schedules the text form prints `No bench schedules` and exits 0.
Contrast `catalog promotions`, which exits 1 when empty. `--json` is checked
before the empty-store branch, so an empty store prints `[]`. Otherwise
`--json` prints the stored rows as a pretty-printed JSON array, and flagged
rows carry `qualificationStage` (see the qualification section below). Every
row carries `id`, `node`, `rel`, `mode`, `intervalSeconds`, `enabled`,
`lastRunAt` and `lastError`; before the first run, the last two are `null`.
The optional suite fields `kind`, `suite`, `engine`, `slots`, `quant`, `ctx`,
`flags` and `hfRevision` appear only when set, with `flags` as the full token
array rather than DECLARED's count.

The text table is built by `rowCells` and `formatScheduleRows` from
`ROW_HEADERS`. It prints one header line, then one row per schedule. The
columns are `ID`, `NODE`, `REL`, `MODE`, `KIND`, `DECLARED`, `EVERY`,
`STATE`, `LAST_RUN` and `LAST_ERROR`. Each column is padded to its widest
cell, columns are separated by two spaces, and trailing spaces are trimmed.
`KIND` and `DECLARED` are as described in the section above. The remaining
columns are:

- `MODE`: `auto`, `text` or `vision`, with `auto` the default.
- `EVERY`: the stored `intervalSeconds` as plain integer seconds, not the
  duration typed. `--every 6h` reads `21600` and `1d` reads `86400`.
- `STATE`: `enabled` or `disabled`.
- `LAST_RUN`: the stored `lastRunAt` timestamp, or `-` before the first run.
- `LAST_ERROR`: the full `lastError`, or `-`.

`parseDurationSeconds`, called from `planAddArgs`, gives `EVERY` its value.
`--every` takes a positive integer with an optional lowercase `s`, `m`, `h` or
`d` suffix; with no suffix it is seconds. Anything else, including `0`, a
decimal, an uppercase suffix or `6hr`, refuses with
`bench schedule add: invalid --every: <value>`. The router's
`benchScheduleAdd` input schema then bounds the interval to 60 seconds through
30 days (`2592000` seconds), before the store is touched; the store schema
carries the same bounds. A value outside that range passes the CLI parse, but
the control plane refuses it with `bench schedule add: ` followed by the
schema's message, a Zod `Too small` message naming 60 or a `Too big` message
above the cap, and nothing is saved.

### Qualification flags in bench schedule list and status

Part of #518. The stage source is `catalogQualificationStages` in
`packages/core/src/workloadRuntime.ts`: the control plane's local catalog
stage for each rel, overlaid with the qualification `applied` and `pin`
overrides (a pin wins whatever the file order). `flagScheduleStages` in
`packages/cli/src/commands/bench-schedule.ts` reads that map once per list
or status and flags only the rows whose rel maps to `experimental` or
`degraded`.

In the text form of both `list` and `status`, a flagged row's line gets the
suffix `  qualification=experimental` or `  qualification=degraded`
appended after the trimmed row. The header line and every unflagged row
stay byte-identical to the unflagged rendering.

In the JSON form, a flagged row carries a `qualificationStage` key set to
`experimental` or `degraded`, both in the `list` array and in `status`'s
`schedules` array. Unflagged rows are unchanged.

Routing semantics: `experimental` is served only on an exact model pin, and
`degraded` routes are ranked behind healthy routes. The flags are a signal
only: schedules, firing and exit codes are unchanged.

`bench schedule add` (Part of #518) reads the same `catalogQualificationStages`
map after the control plane accepts the schedule. When the added `--rel` maps
to `experimental` or `degraded`, a second stdout line
`  qualification=experimental` or `  qualification=degraded` follows
`added <id>`. An unflagged add still prints only `added <id>`, and a refused
add prints no flag. The schedule input and the exit code are unchanged.

### Argument refusals for bench schedule add

`llamactl bench schedule add` takes each valued flag as `--flag value` or
`--flag=value`. Every refusal below prints `bench schedule add: <message>` on
stderr and exits 1 (`runAdd`, `packages/cli/src/commands/bench-schedule.ts`).
The argv is parsed (`parseAddArgs`) and planned (`planAddArgs`) before the
control plane is called, so a refused `add` saves no schedule.

The valued flags are `--every`, `--mode`, `--rel`, `--kind`, `--suite`,
`--engine`, `--slots`, `--quant`, `--ctx`, `--flags` and `--hf-revision`
(`VALUED_ADD_FLAGS`). `--node` is the global flag and is not on that list.
Any other `--` token refuses with `Unknown flag: <arg>`.

A valued flag given twice refuses with `<flag> given more than once`, in
either form (`flagTokenError`). `--quant=Q4_K_M --quant=Q8_0` refuses, and
so does a repeated `--rel`, so a later flag never silently overrides an
earlier one.

A valued flag with no value refuses with `Missing value for <flag>`, and so
does one whose separate value starts with `-` (`separatedValueError`). For
example, `--rel --kind suite` refuses instead of saving `--kind` as the rel,
and `--quant --ctx 4096` refuses instead of reporting a quant-label error.
Unlike `eval perf`, a single leading `-` counts too: `--ctx -1` refuses with
`Missing value for --ctx`. A separate `--flags` value that starts with a
dash keeps its own message (see [Declared launch flags for a suite
schedule](#declared-launch-flags-for-a-suite-schedule)).

`add` takes one positional argument, the schedule `<id>`, and it can appear
anywhere in the argv. A second positional argument refuses with `unexpected
argument '<arg>'` (`addPositional`). So unquoted launch flags after an
attached value refuse: `--flags=--ctx-size 4096 -fa` refuses with `unexpected
argument '4096'`. Quote the list instead: `--flags="--ctx-size 4096 -fa"`.

`--kind` must be `preset` or `suite`. Any other value, including an empty
`--kind=`, refuses with `--kind must be one of preset, suite` (`validateKind`).

Coverage: `packages/cli/test/bench-schedule-add-argv.test.ts`.

### Output and plan refusals of bench schedule add

Part of #522. `llamactl bench schedule add` scans the argv with
`parseAddArgs` left to right (`runAdd`,
`packages/cli/src/commands/bench-schedule.ts`). A `-h` or `--help` token
prints the usage on stdout and exits 0 unless an earlier token was already
refused. Help wins over every planner refusal, so
`llamactl bench schedule add --help` with no id exits 0. The `--context`
and `--cluster-config` refusals still run first, because those global-flag
refusals happen before add parses its own arguments (see the list section
above).

After the argv parses, `planAddArgs` checks the plan and the first failure
wins, in this order: `bench schedule add: id is required`,
`bench schedule add: --node is required`, `bench schedule add: --rel is
required`, `bench schedule add: --every is required`, then
`invalid --every: <value>` when the duration does not parse, then
`bench schedule add: --mode must be one of auto, text, vision`, then the
`--kind` check, then `--suite is required when kind is 'suite'` or
`--suite is only valid when kind is 'suite'`, then the suite id check,
then the `--engine` checks,
then the slots, quant/ctx, flags and hf-revision checks from the
declared-field sections above. Each refusal prints
`bench schedule add: <message>` on stderr and exits 1; the control plane is
never called and nothing is saved. `--node` (or `-n`) is the global flag,
and its value is stored as the schedule's node without being checked
against the config.

`resolveCaller` builds an in-process router caller
(`packages/cli/src/commands/bench-schedule.ts`) rather than dialing a node
agent, so add writes the `bench-schedules.yaml` of the host running the
CLI, or `LLAMACTL_BENCH_SCHEDULES` when that environment variable is set.
The router's `benchScheduleAdd` input schema
(`packages/remote/src/router.ts`) checks again: the interval must be 60
seconds to 30 days; `--suite` and `--engine` must match
`^[a-z0-9][a-z0-9._-]*$`; the quant label is at most 64 characters; and
`--flags` is at most 256 tokens. A schema refusal prints `bench schedule
add: ` plus the Zod issue messages joined with `; ` (`describeCallerError`),
and any other control-plane error prints its message. A duplicate id
refuses as `bench schedule add: schedule with id '<id>' already exists`
(`addSchedule`, `packages/remote/src/bench/schedule.ts`), and the store is
unchanged. In every such case nothing is saved.

Success prints `added <id>` on stdout and exits 0. When the added rel's
routing stage is experimental or degraded, a second `  qualification=<stage>`
line follows; see [Qualification flags in bench schedule list and status](#qualification-flags-in-bench-schedule-list-and-status).
The row is appended with `enabled: true`, mode `auto` unless `--mode` is
given, and `lastRunAt` and `lastError` null.

A CLI `add` checks `--suite` against `PERF_SUITE_IDS` (`perf-quick`,
`perf-full`) in `validateSuiteArgs`, after the two `--suite` kind checks
and before the `--engine` checks. So `--suite perf-bogus` refuses with
`bench schedule add: unknown perf suite 'perf-bogus' (known: perf-quick,
perf-full)`, exits 1, and nothing is saved. The router's
`benchScheduleAdd` does not check the id, so a schedule saved another way
(through the router or by editing `bench-schedules.yaml`) still reaches
the suite runner. At each fire the suite
runner (`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`) runs the engine and
declared-field checks, then `resolvePerfSuite`, before any endpoint work.
`resolvePerfSuite` throws `unknown perf suite '<suite>' (known: perf-quick, perf-full)`
(`packages/eval/src/perf/suites.ts`), and `runWithOutcome`
(`packages/remote/src/bench/scheduleLoop.ts`) stores that text in the
schedule's `lastError`. Use `bench schedule rm` and add again with a valid
suite.

Coverage: `packages/cli/test/bench-schedule.test.ts`.

### Removing and pausing a suite schedule

Part of #522. Two verbs manage a schedule that already exists:
`llamactl bench schedule rm <id>` removes it, and
`llamactl bench schedule toggle <id> on|off` pauses it or resumes it
(`runRm`, `runToggle`, `packages/cli/src/commands/bench-schedule.ts`).

`rm` prints `removed <id>` on stdout and exits 0. `toggle` prints
`<id> enabled` or `<id> disabled` and exits 0, and toggling a schedule to
the state it already has still succeeds. Both list the store before they
write, so an id that is not in the store refuses with
`bench schedule rm: no bench schedule with id '<id>'` or
`bench schedule toggle: no bench schedule with id '<id>'`
(`refuseUnknownId`), exits 1 and writes nothing. `rm` with no id refuses
with `bench schedule rm: id is required`.

`toggle` checks the state before the id. A missing or unknown state,
including a bare `llamactl bench schedule toggle <id>`, refuses with
`bench schedule toggle: state must be on|off`, and only after that does a
missing id refuse with `bench schedule toggle: id is required`. Every
refusal here prints on stderr and exits 1.

Each verb reads only what it needs: `rm` takes the id from its first
argument, `toggle` the id and the state from its first two. Further
arguments are ignored. Neither verb has help of its own, so
`llamactl bench schedule rm --help` looks up a schedule with id `--help`
and refuses with `no bench schedule with id '--help'`. Use
`llamactl bench schedule --help` instead, which covers every subcommand.

Like every subcommand except `add`, both refuse the global `--node`, each
with its own message, and both exit 1 (`refuseUnsupportedGlobals`):

- ``bench schedule rm: --node is only accepted by `bench schedule add` ``
- ``bench schedule toggle: --node is only accepted by `bench schedule add` ``

They also refuse `--context` and `--cluster-config`, because the schedule
store belongs to the control plane rather than to a node or a config file.

Both verbs rewrite the control plane's `bench-schedules.yaml`. That file
lives under the llamactl home, or at `LLAMACTL_BENCH_SCHEDULES` when that
environment variable is set (`defaultScheduleFilePath`,
`packages/remote/src/bench/schedule.ts`), and the writes go through the
router's `benchScheduleRemove` and `benchScheduleToggle` procedures
(`packages/remote/src/router.ts`).

`toggle` patches only `enabled`, so `lastRunAt` and `lastError` survive a
pause. A schedule toggled back on whose interval has already elapsed since
`lastRunAt` is due at once and fires on the next tick. `rm` drops the row
and nothing else: the perf rows it already wrote to `perf.sqlite` stay,
under run ids of the form `<id>-<ISO timestamp>`. `addSchedule` refuses
only an id that is still in the store, so re-adding the same id later is
accepted, and the new runs share the old id prefix.

A disabled schedule is never due (`isDue`), so neither the `bench schedule
run` loop nor a `bench schedule kick` fires it. The tick re-reads the store
before it fires each entry (`packages/remote/src/bench/scheduleLoop.ts`),
so a schedule that was removed or disabled earlier in the same tick never
benches. A bench that is already in flight is not aborted: its perf rows
still land, but `recordRunOutcome` skips stamping `lastRunAt` and
`lastError` for a schedule that was removed or disabled meanwhile, and it
never re-creates a removed one.

So when an exclusive-group arm has finished its window, prefer
`bench schedule toggle <id> off` over deleting the schedule, and toggle it
`on` again at the next window: pausing keeps one row with the whole run
history, and removing and re-adding starts that history over.

Coverage: `packages/cli/test/bench-schedule.test.ts` and
`packages/remote/test/bench/schedule-loop.test.ts`.

### Running the schedule loop and kicking a tick

Part of #522. Schedules only fire while a process is running the tick
loop, and there is exactly one loop host:
`llamactl bench schedule run [--interval=<seconds>]` (`runLoop`,
`parseRunArgs`, `packages/cli/src/commands/bench-schedule.ts`). It runs in
the foreground and stays up until it is signalled, so the usual setup
puts it under launchd or systemd. `llamactl bench schedule kick` runs one
tick in the caller instead.

`--interval` is the tick interval in seconds, and both `--interval 120`
and `--interval=120` are accepted. The value must be all digits and lie
between 30 and 3600; the default is 60. Any other value prints
`--interval must be an integer between 30 and 3600` on stderr and exits 1
(`parseIntervalSeconds`, `intervalError`). Any other argument prints
`Unknown flag: <arg>` on stderr, with no `bench schedule run:` prefix,
and exits 1. `-h` and `--help` print the schedule usage and exit 0.

On start the loop host takes the run lock, and the first tick fires at
once: a schedule that is already due benches immediately instead of one
interval later (`startBenchScheduler`, `acquireRunLock`,
`packages/remote/src/bench/scheduleLoop.ts`). It then prints
`bench-scheduler: running (tick every <n>s); Ctrl-C to stop` on stderr,
where `<n>` is the interval in seconds.

SIGINT and SIGTERM stop it. A stop request schedules no further ticks and
starts no further due schedules in the tick already under way, because
that tick stops at its schedule list before the next entry
(`packages/remote/src/bench/scheduleLoop.ts`). A bench already in flight
is not aborted: the host prints
`bench-scheduler: stop requested, waiting for in-flight bench to finish`
once and waits for it (`drainInflight`). It then prints
`bench-scheduler: stopped` and exits 0. The worst-case stop time is one
bench timeout, 15 minutes, so set the launchd or systemd stop timeout to
at least that, or the supervisor kills a bench in mid-run.

A refused start prints `bench schedule run: <message>` on stderr and
exits 1, and in practice the only refusal is the run lock described
below.

`llamactl bench schedule start` and `llamactl bench schedule stop` are
not daemon controls: both print the refusal and exit 1. The refusal
points at `bench schedule run` as the command that hosts the loop, and at
Ctrl-C or SIGTERM as the way to stop it.

The lock is one file, `bench-schedule-run.lock`, kept beside
`bench-schedules.yaml` (`benchRunLockPath`,
`packages/remote/src/bench/schedule.ts`). It records the holder's pid and
start time. A `run` holds it for its whole lifetime; a `kick` holds it for
one tick. While a live pid holds it, both refuse with
`a bench scheduler run already holds the run lock (pid <pid>, started
<startedAt>); stop it before kicking or starting another run`, and
`<startedAt>` reads `unknown` when the file carries no start time.

The lock is never waited for: it is taken or refused. It is reclaimed
when the pid inside it is dead or is the caller's own pid, and an empty
lockfile, or one that is not valid JSON, reads as no holder at all and is
reclaimed too. A `run` that was killed outright therefore leaves a lock
the next `run` or `kick` clears. Contention that survives four reclaim
attempts gives up with `bench scheduler run lock at <path> stayed
contended; try again`.

`llamactl bench schedule kick` (`runKick`) takes no arguments and ignores
any it is given. It has no help of its own, so
`bench schedule kick --help` runs a real tick instead of printing help;
use `llamactl bench schedule --help`, which covers every subcommand.

That tick runs in the kicking process and fires every due, enabled
schedule in turn. For each bench that ran it prints `<ts> <id> <node> ok`
or `<ts> <id> <node> FAIL <message>`, one line per bench, and the rel is
not printed (`formatRecentEntry`). It exits 1 when any of those lines is
a FAIL and 0 when every bench succeeded. When nothing is due it prints
`no schedules due` and exits 0. While a `run` holds the run lock it prints
`bench schedule kick: <message>` on stderr and exits 1.

A FAIL message is the bench's own error. The two that matter in a window
are the run cap, `bench run timed out after 15m`, and a runner rejection
such as `unknown engine '<engine>' for schedule '<id>'`, which the perf
suite runner raises before it resolves any endpoint
(`createPerfBenchSuiteRunner`,
`packages/cli/src/commands/bench-schedule.ts`). The CLI always configures
that runner, so a suite schedule with a bad engine is refused by the
runner and lands in the schedule's `lastError` rather than being skipped.

A failed bench still stamps `lastRunAt` together with `lastError`
(`recordRunOutcome`). A schedule that just failed is not due again until
its `EVERY` interval has elapsed, so a `kick` straight after a failure
prints `no schedules due`.

`llamactl bench schedule status [--json]` (`runStatus`) prints the
schedule table first. It has the same columns as `list`, and no
`No bench schedules` line when the store is empty: an empty store prints
no rows. Then it prints one loop line, and after it that process's recent
entries.

Because the CLI calls the scheduler in-process, the loop line describes
the printing process, never another one. A separate `status` therefore
prints
``loop: not running in this process (start it with `llamactl bench schedule run`)``
and no recent lines, even while a `run` is alive in another process
(`formatLoopLine`). The running form `loop: running (tick every <n>s, last
tick <time|->, next tick <time|->, inflight: yes|no)` appears only from
the process hosting the loop.

So checking for a live `run` means reading the lock, not the loop line:
the pid in `bench-schedule-run.lock` is that of whichever `run` or `kick`
last took it, and a `run` that crashed leaves its own dead pid there until
the next `run` or `kick` reclaims it. Confirm the pid is alive and that it
is a `bench schedule run` (for example with `ps -p <pid>`) before
trusting it, or read the `LAST_RUN` and `LAST_ERROR` columns: a schedule
whose `LAST_RUN` keeps advancing on its own interval has a live loop
behind it.

`--json` prints one `{ loop, schedules }` object, whose `loop` is that
same process-local state.

Coverage: `packages/cli/test/bench-schedule.test.ts` and
`packages/remote/test/bench/schedule-loop.test.ts`.

### Comparing perf runs for an arm

`perf.sqlite` rows from `llamactl eval perf` and from scheduled suites can
be compared run against run with the perf diff script (`perfDiffMain`,
`packages/eval/src/perf/diff.ts`, #663). `llamactl eval perf-diff` exposes it
on an installed CLI: `llamactl eval` has the `run`, `report`, `leaderboard`,
`perf` and `perf-diff` subcommands (`runEval`,
`packages/cli/src/commands/eval.ts`), and `perf-diff` delegates to
`perfDiffMain`, so it takes the same flags and gives the same exit codes and
`perf-diff:` messages as the script below. Run it from
the repo root. The synopsis is copied verbatim from the script's header
comment:

```text
bun packages/eval/src/perf/diff.ts --base <run_id> --candidate <run_id> \
  [--db <path>] [--model <name>] [--format md|json] [--tolerance <fraction>]
```

`--base` and `--candidate` are required; without either the script exits 1
with `perf-diff: --base and --candidate are required`. `--db` defaults to
`perf.sqlite` under `eval/` in the llamactl home (`defaultPerfDbPath`,
`packages/eval/src/perf/diff.ts`), the same file `eval perf` and `bench
schedule` suites write. The store is opened read-only, so a diff never
writes to it, and a missing file exits 1 with `perf-diff: db not found at
<path>`. A run id with no rows exits 2 with `perf-diff: no perf rows for
run '<id>'`. A run that holds more than one model exits 1 with
`perf-diff: run '<id>' holds more than one model; pass --model <name>`,
and `--model` then filters both runs. Base and candidate may be different
arms or engines. The Markdown output starts with `baseline: <run_id>
(<model>, <engine>)` and `candidate: <run_id> (<model>, <engine>)` lines
(`renderPerfDiffMd`), and `--format json` prints `baseline`, `candidate`,
`diffs` and `provenance` (`renderPerfDiffJson`).

Flags are given as `--flag value` or `--flag=value`. An unknown flag exits 1
with `perf-diff: unknown flag '<arg>'`, a bare argument exits 1 with
`perf-diff: unexpected argument '<arg>'`, and a flag with no value, an empty
value, or another `--` flag where its value should be exits 1 with
`perf-diff: missing value for <flag>`. A flag given twice exits 1 with
`perf-diff: <flag> given more than once`. So a mistyped `--tolerance` can no
longer silently fall back to 0, and a valueless `--db` no longer reads the
default store.

Rows are matched on suite and metric name (`diffPerfRuns`,
`packages/eval/src/perf/diff.ts`). Each metric's direction comes from
`PERF_METRIC_HIGHER_IS_BETTER`: higher is better for `prefill_4k_tps`,
`prefill_16k_tps`, `prefill_32k_tps`, `prefill_64k_tps`, `decode_tps`,
`spec_acceptance`, `c1_tps`, `c2_tps` and `c4_tps`; lower is better for
`load_cold_ms`, `load_warm_ms`, `ttft_ms`, `ssd_read_bytes`,
`ssd_write_bytes`, `peak_rss_bytes` and `peak_gtt_bytes`. A metric with no
direction is reported `unavailable` with `no direction for metric <name>`.
The direction table is read by only its own keys (`diffPerfRuns`,
`packages/eval/src/perf/diff.ts`), so a metric named after an
`Object.prototype` member such as `constructor` or `toString` has no
direction either: it is `unavailable`, never `regressed`, and does not change
the exit code.
The verdicts are `improved`, `regressed`, `unchanged` and `unavailable`.

`--tolerance <fraction>` defaults to 0 and must be a finite number >= 0.
It must be a plain decimal such as `0.05` or `.5`
(`parseTolerance`, `packages/eval/src/perf/diff.ts`): a hex, binary or
octal literal such as `0x10`, a leading sign, and blank or space-padded
values exit 1 with the same message, so a typo such as `0x10` can no
longer widen the band to 16 times the baseline and turn a regression into
`unchanged`; an exponent such as `5e-2` is refused too, so the flag keeps
one canonical spelling.
It is a fraction of the baseline value, not an absolute delta: a change no
larger than `abs(baseline) * <fraction>` is `unchanged` (`compareMetric`,
`packages/eval/src/matrix/diff.ts`). When either side is `unavailable`,
including a metric missing from one run (`missing in baseline` or `missing
in candidate`), the verdict is `unavailable` with both sides' reasons,
never `regressed`.

The script exits 3 when any metric is `regressed` and 0 otherwise. An
`unavailable` metric never counts as a regression, so exit 0 does not mean
every metric was measured: read the verdict column. The diff compares perf
metrics and provenance, not promotion metrics, so the promotion cells in
the table above stay `unavailable`.

### Provenance in a perf diff

After the metric table, the Markdown output has a second table headed
`| Provenance | Baseline | Candidate | Verdict |` (`renderPerfDiffMd`,
`packages/eval/src/perf/diff.ts`). It compares the provenance of the first
row of each run, the same row the header's engine comes from
(`perfDiffMain`), field by field in the order of
`PERF_PROVENANCE_DIFF_FIELDS`: `engine`, `engine_version`, `engine_commit`,
`binary_sha256`, `gguf_sha256`, `hf_revision`, `quant`, `ctx`, `flags` and
`host` (`diffPerfProvenance`). A field is `same` when both values are equal,
with `flags` compared token by token, and `differs` otherwise. A field that
is null on either side, including a field missing from an older row, is
`unavailable` and never `differs`. Its reason is that side's `unavailable`
entry from the recorded provenance, or `not recorded` when the row holds
none, prefixed with the side as for metrics. An unavailable value renders as
`unavailable`, and an empty `flags` list, which declares an engine launched
with no flags, renders as `(none)`. The JSON output carries the same
comparison under `provenance`, one entry per field with its baseline and
candidate values, verdict and reason; an unavailable side is null there
(`renderPerfDiffJson`). Provenance never changes the exit code: a pair of
runs whose only difference is provenance exits 0, so a `differs` row
explains a metric change but is not a regression.

After the provenance table, the Markdown output lists every field whose
verdict is `unavailable` under an `Unavailable provenance:` line, one line
per field in table order, giving the field name and its reason, so the
reason the table cell leaves out is readable without the JSON output. The
list is omitted when no field is `unavailable`. Unavailable metric reasons
have their own `Unavailable metrics:` list, which comes before the
provenance table.

### Load and prefill metrics for an arm

`load_cold_ms` and `load_warm_ms` are measured only when the caller injects
load hooks (`PerfSuiteLoadHooks` and `runLoadHook`,
`packages/eval/src/perf/runner.ts`). The runner times each hook and trusts it
to resolve only once the engine can serve; it performs no readiness probe of
its own. An optional `beforeWarm` hook runs untimed before the warm hook's
clock starts. A scheduled suite never injects load hooks, and `llamactl eval perf`
injects them only with `--launch`, so from a scheduled suite, and from
`eval perf` without `--launch`, the two load metrics are always recorded
`unavailable`, each with a reason naming the caller. `eval perf` records
`eval perf runs against an engine already serving '<model>' at <url>; it does not launch or reload the engine, so cold/warm model-load time is not measured`
(`buildOpts`, `packages/cli/src/commands/eval-perf.ts`). A scheduled suite
records
`model load for <rel> happens on node '<node>'; scheduled suites reach an already-serving engine through the agent gateway and do not load or reload it, so cold/warm load time is not measured`
(`createPerfBenchSuiteRunner`, `packages/cli/src/commands/bench-schedule.ts`).
A caller that passes neither hooks nor a reason gets
`no load hooks injected (engine not managed by the suite)`. A hook that throws
records `<metric> failed: <message>`, and a non-finite or negative elapsed
time records `non-finite load time`. Because an `unavailable` metric never
counts as a regression, the perf diff reports both load metrics `unavailable`
for runs from these commands, never `regressed`. When the cold hook throws,
`beforeWarm` and the warm hook still run, so the engine can serve the rest of
the suite, but the warm hook's time is not stored: `load_warm_ms` records
`load_warm_ms is not a warm load: the cold load before it failed: <message>`
(`runLoadPhase`, `packages/eval/src/perf/runner.ts`), because no cold load
completed before the relaunch. A warm hook or `beforeWarm` that throws itself
still records `load_warm_ms failed: <message>`.

A scheduled suite never measures prefill, even when the schedule declares
`--ctx`. The suite runner sets `prefillReason` to
`prefill for <rel> on node '<node>' is not measured; scheduled suites reach the engine through the agent gateway, which forwards only /v1/* and not the engine's /tokenize`
(`createPerfBenchSuiteRunner`, `packages/cli/src/commands/bench-schedule.ts`).
`runPrefillSize` records that reason for every prefill size before any context
check and without calling `/tokenize` (`runPrefillSize`,
`packages/eval/src/perf/runner.ts`). For background, the gateway's
`/v1/models` entries carry no `context_length`, `max_model_len` or `meta`
(`buildListOpenAIModels`, `packages/core/src/openaiProxy.ts`). The gateway
routes only `/v1/*` paths, and `/tokenize` is not one of them. For prefill
evidence on an arm, run `llamactl eval perf` against the engine's own URL.

Prefill runs after the load phase. The model context comes from the suite's
`ctx` option (`--ctx` on `eval perf`), then the provenance `ctx`, then the
`context_length`, `max_model_len`, `meta.n_ctx` or `meta.n_ctx_train` of the
`/v1/models` entry whose `id` is the suite's model name, or of the only entry
when the engine lists exactly one (`resolveModelCtx`,
`packages/eval/src/perf/runner.ts`). When the engine lists several entries and
none has that `id`, no context is resolved; another served model's context is
never borrowed.
A `/v1/models` context field counts only as a positive safe integer: a
fractional or unsafe value such as `4096.5`, `1e300` or `2^53` is skipped like
a missing field, so the next field in that order is read, and an entry whose
fields are all skipped records the entry reason below (`ctxFromModelsPayload`,
`packages/eval/src/perf/runner.ts`).
With `--launch`, the suite `ctx` is the launch flags' context size instead of
`--ctx` (see Measured load with --launch).
Without `--launch` and without `--ctx`, a `llamacpp` or `gufo` run takes the
suite `ctx` from the context size `--flags` declares (see Context size
declared in --flags).
With no context, each of `prefill_4k_tps`, `prefill_16k_tps`,
`prefill_32k_tps` and `prefill_64k_tps` is recorded `unavailable` with a
reason naming the cause. When the `/v1/models` request itself fails, each
size instead records `model context unknown: /v1/models failed: <message>`
with the request's error, for example
`model context unknown: /v1/models failed: listModels HTTP 503: <body>`. When
`/v1/models` answers but yields no context, the reason names that cause:
`model context unknown: /v1/models returned no data array` when there is no
data array, `model context unknown: /v1/models lists no models` when the
array is empty, `model context unknown: /v1/models lists <n> models and none
has id '<model>'` when several entries match none, and `model context
unknown: the /v1/models entry '<id>' has no positive context_length,
max_model_len, meta.n_ctx or meta.n_ctx_train` for an entry with no usable
context field. Bare `model context unknown` remains only as the fallback.
Either way the prefill reason from a scheduled suite still wins
(`resolveModelCtx`, `packages/eval/src/perf/runner.ts`). Otherwise each size
builds a token-exact prompt
through the engine's `/tokenize` endpoint (the `tokenizePath` default in
`createHttpPerfEngineClient`, `packages/eval/src/perf/client.ts`) before the
context guard, so a missing tokenize endpoint is reported the same way at
every size. An HTTP error records
`<metric> failed: tokenize HTTP <status> at /tokenize`. A prompt that cannot be
matched to the target count records
`could not build a token-exact prompt` with the mismatch named. The filler is
the target plus 16 words, so a tokenizer that yields fewer tokens than the
target records
`could not build a token-exact prompt: the tokenizer split a <words>-word filler into <n> tokens, fewer than the <target>-token target`,
and a prompt whose first `<target>` pieces do not re-tokenize to exactly
`<target>` tokens records
`could not build a token-exact prompt: the first <target> token pieces re-tokenize to <n> tokens`
(`buildTokenExactPrompt`, `packages/eval/src/perf/runner.ts`). A size whose
tokens plus the suite's decode tokens (16 for `perf-quick`, 64 for
`perf-full`; `PERF_SUITES`,
`packages/eval/src/perf/suites.ts`) exceed the context records
`prefill <n> tokens exceeds model context <ctx>`. An engine whose own
prompt-token count is more than 8 off the target records
`engine counted <n> prompt tokens for target <target>` (`runPrefillSize`,
`packages/eval/src/perf/runner.ts`).

### Measured load with --launch

With `--launch`, `eval perf` starts llama-server itself through the eval
matrix lifecycle. In order, the cold hook calls `ensureModelServing`, the
untimed `beforeWarm` hook calls `teardownIfOwned`, the warm hook calls
`ensureModelServing` again, and a final `teardownIfOwned` runs in `finally`
even when the suite throws. Cold is the first launch and warm is the relaunch
after that teardown; the runner calls `beforeWarm` before it starts the warm
clock, so `load_warm_ms` excludes tearing the cold boot down. Each load is
timed until `/health` and the `/v1` boot probe pass (`ensureModelServing`,
`packages/eval/src/matrix/lifecycle.ts`). `load_cold_ms` and `load_warm_ms`
are measured only for an engine eval perf starts. The OS page cache is not
dropped, so warm load includes whatever cache the cold boot left behind.

The residency group comes from the `--gguf` path relative to the resolved
`LLAMA_CPP_MODELS` when that relative path names a catalog row, falling back
to `--model` (`launchRefusal`, `packages/cli/src/commands/eval-perf-launch.ts`,
which delegates to `launchGateRefusal`, `packages/eval/src/matrix/launch-gate.ts`).
Provenance flags are the launch args: the `--flags` list becomes the launched
spec's `extra_args`, and no `--flags` records an explicit empty list rather
than the not-known reason used for an externally launched engine. Provenance
`ctx` is the last `--ctx-size N`, `--ctx-size=N` or `-c N` in those launch
flags, the same rule the matrix runner applies (`lastCtxSize`,
`packages/eval/src/matrix/runner.ts`), and the suite uses that value as the
model context for prefill. Launch flags that declare none record `ctx` null
with the reason
`--launch flags declare no positive --ctx-size/-c; the launched llama-server picks its context size itself`.

Validation refuses, in order, with
`--launch starts llama-server through the eval matrix lifecycle and supports only --engine llamacpp (got <engine>)`,
`--launch does not support an IPv6 --url (got <host>); use 127.0.0.1 or localhost`,
`--launch needs a loopback --url (got <host>); the engine is started on this machine`,
`--launch needs an http:// --url (got <scheme>); the eval matrix lifecycle starts and probes llama-server over plain HTTP`,
`--launch needs an explicit port in --url`,
`--launch needs --binary <path> and --gguf <path>`,
`--launch needs an existing --binary (not found: <path>)`,
`--launch needs an existing --gguf (not found: <path>)`,
`--pid cannot be combined with --launch; the launched engine's PID is not known before the suite starts`,
`--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags`, and
`--flags cannot carry <flag> with --launch; the launched llama-server takes its model from --gguf and its plain-HTTP listen address from --url`.
Giving the boolean a value refuses with `--launch takes no value`.

The scheme check runs before the explicit-port check, and `<scheme>` is the
URL protocol with its trailing colon, so `https://127.0.0.1:18443` refuses
with `(got https:)`. The `--flags` check exists because `buildLlamaCppBootCommand`
(`packages/eval/src/matrix/lifecycle.ts`) passes `-m <--gguf> --host <host>
--port <port>` ahead of the `--flags` list, and llama.cpp keeps the last
value of a repeated flag: a model source in `--flags` would launch an
artifact the residency gate and the gguf provenance never checked, and a
listener override would move or TLS-wrap `/health` so the plain-HTTP boot
probe never answers. The owned names are `-m`, `--model`, `-mu`,
`--model-url`, `-hf`, `-hfr`, `--hf-repo`, `-dr`, `--docker-repo`, `--host`,
`--port`, `--api-prefix`, `--ssl-key-file` and `--ssl-cert-file`
(`LAUNCH_OWNED_FLAGS` and `launchOwnedFlag`,
`packages/cli/src/commands/eval-perf-launch.ts`). Each token matches by
exact name, in the separate form and, for `--` names, the inline
`--flag=value` form; `_` is normalised to `-` in `--` tokens the way
llama.cpp does, so `--hf_repo` refuses as `--hf-repo`. The first owned token
is reported, and the scan is token-wise, so a value spelled like an owned
flag (`--alias --port`) refuses too. Look-alikes stay legal: `--model-draft`,
`-md`, `-ngl`, `--ssl-ciphers` and `--alias`. Both refusals come from
`validateLaunch`, which `prepareLaunch` (`packages/cli/src/commands/eval-perf.ts`)
runs before the residency gate and the `/health` preflight, so a refused
launch never reads residency rows or probes the port. Coverage:
`packages/cli/test/eval-perf-launch-owned-flags.test.ts`.

After validation and before the residency gate, `prepareLaunch`
(`packages/cli/src/commands/eval-perf.ts`) refuses when
`LLAMA_ARG_MODEL_URL`, `LLAMA_ARG_HF_REPO` or `LLAMA_ARG_DOCKER_REPO` is set
to a non-empty value. They are checked in that order and the first one set is
named, with
`--launch cannot run with <variable> set in the environment; llama-server reads it when -mu/-hf/-dr are missing from argv and would load an artifact other than --gguf`
(`LAUNCH_MODEL_SOURCE_ENV` and `launchModelSourceEnvRefusal`,
`packages/cli/src/commands/eval-perf-launch.ts`). The reason: the launched
llama-server inherits the environment, and llama.cpp applies those variables
when the matching flag is absent, so the engine could load an artifact other
than the `--gguf` the residency gate checked. The message names the variable
but never its value. Not refused: empty values, `LLAMA_ARG_MODEL` and
`LLAMA_ARG_HF_FILE` (the launch's own `-m` overrides `LLAMA_ARG_MODEL`, and
`LLAMA_ARG_HF_FILE` is used only together with a repo). Like the validation
refusals, it exits 1 before residency rows are
read, the port is probed or the perf database is opened. Coverage:
`packages/cli/test/eval-perf-launch-model-source-env.test.ts`.

Before launching, `preflightLaunch` (`packages/cli/src/commands/eval-perf-launch.ts`)
probes `GET /health`. Any resolved response, even a non-2xx response, means
the port is occupied and refuses with
`--launch needs a free port, but something is already answering at <url> (GET /health returned HTTP <status>)`;
a rejected fetch means the port is free. The residency gate is the same
read-only exclusive-group gate used by sandbox eval launches and can refuse
with
`residency lifecycle refused <model> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`
(`exclusiveGroupLaunchRefusal`, `packages/remote/src/residency/direct-lifecycle.ts`).

On Linux, `peak_rss_bytes` is `VmHWM` in `/proc/<pid>/status` of the boot that
`eval perf` owns when the memory phase runs, which is the warm relaunch
(`createLaunchLoadHooks`, `packages/cli/src/commands/eval-perf-launch.ts`, and
`createPerfHostReaders`, `packages/eval/src/perf/readers.ts`). If no launched
engine has a PID then, it records `peak-RSS reader failed: engine PID
not known when the reader ran`. SSD I/O records
`--launch relaunches the engine between the cold and warm load, so no single
engine process spans the suite; per-process SSD I/O (/proc/<pid>/io) is not
measured` (`LAUNCH_IO_REASON`, `packages/cli/src/commands/eval-perf-launch.ts`),
because the cold and warm boots are different processes. GTT is unchanged. On macOS, SSD
I/O records the same `LAUNCH_IO_REASON`, peak RSS is read through `proc_pid_rusage` for
the warm relaunch PID, and GTT keeps its Linux-only reason.

Because the engine is not up before the suite starts, `GET /props` is not
probed. Without an explicit `--slots <n>`, c2/c4 record
`--launch starts the engine inside the perf suite, so GET /props is not probed before the run; pass --slots <n> to measure c2/c4`
(`LAUNCH_SLOTS_REASON`, `packages/cli/src/commands/eval-perf-launch.ts`).

In this race, a boot that is not `owned` means another engine won the port race. The load
metric records
`an engine was already serving at <host>:<port> before --launch started one; cold/warm load is measured only for an engine eval perf starts`,
and after the table prints the run exits 1 with
`--launch did not start the engine at <url>; run <run-id> measured an engine it did not launch`.
If the launch itself fails, the suite still stores the rows it captured and
the run exits 1 with
`--launch failed to start the engine at <url>: <message>`.

### Host reader failures for an arm

When a host reader is present but does not produce a valid sample,
`runPerfSuite` (packages/eval/src/perf/runner.ts) records why, and the
metric is never recorded as 0. The I/O reasons live in `runIoPhase`
(`packages/eval/src/perf/runner.ts`): a reader that throws at the start or
the end sample records `I/O reader failed: <message>`; a present reader
that returns null at either point records `I/O reader returned no sample`;
and one returning a sample whose counts are not non-negative safe integers
records `I/O reader returned an invalid sample (read_bytes <read>,
write_bytes <write>); I/O byte counts must be non-negative safe integers`,
chosen in `ioReaderReason`. A failure wins over an invalid sample, and the
start sample wins over the end sample. An invalid sample wins over a null
sample whatever its position, so a null start sample with an invalid end
sample records the invalid-sample reason. When both samples are valid but
either counter is smaller at the end than at the start, `runIoPhase`
records both SSD metrics as unavailable with `I/O counters decreased
between the start and end samples (read_bytes <start> -> <end>, write_bytes
<start> -> <end>); the sampled process likely restarted`, because
per-process counters never decrease; equal start and end counters record 0,
since that is a measured zero delta. Peak RSS works the same way through
`readPeakRss` and `runMemoryPhase`: a throwing peak-RSS reader records
`peak-RSS reader failed: <message>`, a reader returning null records
`peak-RSS reader returned no sample`, and one returning anything other
than a positive safe integer records `peak-RSS reader returned
<value>; a peak RSS must be a positive safe integer byte count`, chosen in
`peakRssReason`. Like the GTT `usedBytes` case, the reason names the
returned value, so the metric is never recorded as 0 or as a fractional
byte count. For GTT, `readPeakGtt` records `GTT reader failed: <message>`
for a throw and `GTT reader returned no sample` for a null observation, and
`gttObservationReason` names a non-ok observation `GTT reader returned no
sample (status: <status>)`, or `GTT reader returned no sample (status:
<status>, source: <source>)` when the observation names a source; an
observation with status ok whose `usedBytes` is not a non-negative safe
integer (null, negative, fractional, non-finite or above
`Number.MAX_SAFE_INTEGER`) is named with its `usedBytes` value, so
`peak_gtt_bytes` is never recorded as a fractional or unsafe byte count; a
`usedBytes` of 0 is a measured zero and records 0. The first failure message comes from
`readerErrorMessage`, which passes a thrown `Error`'s message through and
stringifies anything else. An ok GTT sample from any phase still wins over
a failed one (`peakGttMetric`, `packages/eval/src/perf/runner.ts`). Absent
readers keep their caller-named reasons, as described in Capturing evidence
for an arm.

On Linux the shipped `createPerfHostReaders`
(packages/eval/src/perf/readers.ts) lets a failed /proc read reject with the
read error, so `eval perf` records `I/O reader failed: <message>` or
`peak-RSS reader failed: <message>` naming the errno and the path; for an
engine running as another user that reads
`I/O reader failed: EACCES: permission denied, open '/proc/<pid>/io'`. /proc
text it cannot parse still resolves null and records
`I/O reader returned no sample` or `peak-RSS reader returned no sample`. A
parseable `VmHWM: 0 kB` resolves 0 and therefore records `peak-RSS reader
returned 0; a peak RSS must be a positive safe integer byte count`, not the
no-sample reason. On macOS, `createPerfHostReaders` rejects on a non-zero
`proc_pid_rusage` return,
so `eval perf` records
`I/O reader failed: proc_pid_rusage(<pid>, RUSAGE_INFO_V2) returned <rc>` or
`peak-RSS reader failed: proc_pid_rusage(<pid>, RUSAGE_INFO_V4) returned <rc>`;
a throwing `proc_pid_rusage` call rejects with its own error. A counter above
`Number.MAX_SAFE_INTEGER`, or a zero lifetime footprint, still resolves null
and records the `... returned no sample` reasons there. The GTT probe `probeGpuGtt`
(packages/fleet-supervisor/src/node-probe.ts) reports `denied` when the
counters are not readable, `unavailable` when no card exposes them, and
`unsupported` off Linux, and reports an empty source for each of them. On
a loopback Linux `eval perf` run, the stored `peak_gtt_bytes` reason is
therefore the status-only form, for example `GTT reader returned no sample
(status: denied)`. The source clause appears only for an injected reader
that names a source.

### Arguments, output and refusals of supervisor audit

Part of #522. `llamactl supervisor audit [flags]` reads the fleet audit log
of `mcp-audit` records. Only two MCP tools write that file:
`llamactl_admit_measure` and `llamactl_supervisor_execute`. They write
through the local best-effort `appendAudit` in
`packages/mcp/src/tools/fleet.ts`. Every other MCP write tool (composites,
embersynth, workload mutations and others) audits through `appendAudit`
from `@novaproto/mcp-shared`. That writes separate per-server logs under
the home directory, which `LLAMACTL_MCP_AUDIT_DIR` can redirect; `supervisor
audit` does not read those logs. The wiring is `runSupervisorAudit` in
`packages/cli/src/commands/supervisor.ts`, and the reading is
`readAuditEntries` in `packages/fleet-supervisor/src/audit-reader.ts`. The
default path comes from `defaultFleetAuditPath` in
`packages/fleet-supervisor/src/journal.ts`: `$LLAMACTL_FLEET_DIR/audit.jsonl`
when LLAMACTL_FLEET_DIR is set, otherwise
`~/.llamactl/fleet-supervisor/audit.jsonl`. The usage text names only the
home default. `--journal=<path>` and the global `--node` have no effect on
audit.

Help and exit codes follow the shared `runSupervisor` rules. With no
subcommand it prints the usage and exits 1. `-h` or `--help` anywhere prints
the usage on stdout and exits 0. An unknown subcommand prints
`Unknown supervisor subcommand: <subcommand>` and the usage on stderr, and
exits 1. A flag value that throws in `parseFlags` prints its message on
stderr and exits 2. Once the flags parse, audit exits 0, in text and in
`--json` mode, when the file is missing, empty or readable. The exception:
when the path exists but cannot be read — for example a directory passed to
`--audit-path`, or a file without read permission — the stream read throws.
Neither `readAuditEntries` nor `runSupervisorAudit` catches it, and
`packages/cli/src/bin.ts` awaits `runSupervisor` directly. So the command
exits non-zero with the raw error (such as EISDIR or EACCES) on stderr and
prints no audit header.

Valued flags accept only the `--<flag>=<value>` form. With `--limit 5` the
default stays in place and the `5` is silently ignored. `--audit-path=<path>`
picks the file. The deprecated `--audit=<path>` does the same and prints
`supervisor audit: --audit is deprecated; use --audit-path` on stderr, once
per process. `--tool=<name>` is an exact match on the entry's tool.
`--outcome=` filters only for `denied`, `success` or `error`; any other
value is silently ignored and applies no filter. `--since=<iso-ts>` keeps
entries whose `Date.parse(ts)` is at or after `Date.parse(since)`. An
unparseable `--since` applies no filter, and an entry whose ts is
unparseable is kept even when `--since` is set. `--limit=<n>` defaults to
50 (the usage says `Default 50, cap 500`); `--limit=0` or a non-numeric
value falls back to 50. Values above 500 are capped at 500, and values
below 1 read as 1. A negative value
refuses with `supervisor: --limit must be finite non-negative (got <value>)`
and exits 2. `parseFlags` parses every supervisor flag, so `--interval=-1`,
for example, also refuses with exit 2 under audit.

The reader skips blank lines and counts a line that is not valid JSON in
`malformedLines`. Valid JSON that is not an audit entry is skipped silently
and not counted: a line fails the check when its kind is not `mcp-audit`,
its ts or tool is not a string, or its outcome is not one of the three
values. Entries come newest first by string comparison of `ts`
(`localeCompare`), not by parsed time. `total` is the count after filters
and before the limit. A missing file yields no entries, with `total` 0 and
`malformedLines` 0.

In text output, when malformedLines > 0 the first line is
`audit: <n> malformed lines skipped`. Next comes
`audit: <path> total=<total> entries=<count>`, with two spaces before
total, followed by a blank line. Then one line per entry:
`<ts>  <outcome>  <tool>  input=<summary>  detail=<detail>`, with the
outcome padded to 7 and the tool padded to 30 characters. The summary of a
non-object or an empty object is `{}`. Otherwise it lists, in this order
and space-separated inside braces, a token for each present key:
`proposalId:"<v>"`, `name:"<v>"`, `error:"<first 40 characters>"` (only
when error is a string), `auto:<v>` (unquoted), `memMb=<v>` (with `=`,
unquoted) and `action:"<v>"` (only when action is a string). When none of
those tokens apply, the summary falls back to compact JSON, cut at 80
characters with `...` appended. The detail column shows `detail.error`
verbatim when it is a non-empty string, and otherwise the same summary.
With no entries, only the header and the blank line print.

`--json` prints pretty JSON (2-space indent) of
`{entries, total, auditPath, malformedLines}` and does not print the
malformed-lines line.

Coverage: `packages/cli/test/supervisor-audit.test.ts` and
`packages/fleet-supervisor/test/audit-reader.test.ts`.

### Reading swap observations in the supervisor journal

Part of #522. `llamactl supervisor serve` and `llamactl supervisor tick`
(the alias for `--once`) append one fleet-snapshot entry per tick to
`$DEV_STORAGE/fleet-supervisor/journal.jsonl`. When DEV_STORAGE is unset
the path is `~/.llamactl/fleet-supervisor/journal.jsonl`, and
`--journal=<path>` overrides both forms. The path resolution is
`defaultFleetJournalPath` in `packages/fleet-supervisor/src/journal.ts`;
the CLI usage text is in `packages/cli/src/commands/supervisor.ts`.

`appendFleetJournal` writes each entry as compact JSON, one entry per line,
so the kind key appears as `"kind":"fleet-snapshot"` with no space after
the colon. The swap readings ride on that fleet-snapshot line
(`FleetSnapshotEntry`, `packages/fleet-supervisor/src/types.ts`): the
sample is `swap_io` under `node_mem`, and the derived rate is `swapRate`
at the top level. Filter the journal with:

```sh
jq -c 'select(.kind=="fleet-snapshot") | {at: .ts, swap_io: .node_mem.swap_io, swapRate}'
```

`node_mem.swap_io` (`probeNodeMem`,
`packages/fleet-supervisor/src/node-probe.ts`) carries `status`, `source`,
`observedAtMs`, `swapInBytes` and `swapOutBytes`. The source is
`/proc/vmstat` on Linux and `vm_stat` on macOS. When a counter or the page
size cannot be read, the sample is `"status":"unavailable"` with
`observedAtMs`, `swapInBytes` and `swapOutBytes` null, and the source is
still named. A null reading is unknown, never zero.

`swapRate` is either `{"known":true,...}` or
`{"known":false,"reason":...}` (`deriveSwapRate`,
`packages/core/src/resources/memory.ts`). A known rate carries
`swapInBytesPerSec`, `swapOutBytesPerSec`, `intervalMs` and `source`. The
rates are the counter deltas in bytes per second over the `intervalMs`
between the two samples' `observedAtMs`; `source` is the current sample's
source.

The unknown-rate reasons are:

- `unknown-source`: no previous sample. Because loop state is memory-only,
  a rate needs two consecutive ticks of one running loop; the first tick of
  every serve loop has no previous sample. The single tick of
  `llamactl supervisor tick` or `--once` always reads `unknown-source`
  (`observeSwapRate`, `packages/fleet-supervisor/src/loop.ts`). It also
  applies when either sample is not ok, has an empty source or has a null
  counter.
- `stale-source`: a sample is older than `2 × max(--interval, 5 s)`; the
  5 s is the probe timeout. That is 60 s with the default --interval=30.
- `counter-reset`: a cumulative counter went down, for example after a
  reboot.
- `source-changed`: the two samples name different sources.
- `invalid-input`: a negative or non-finite counter, a future timestamp, or
  a current sample not later than the previous one.

When a probe has no swap counters at all — the `unsupported-platform`
snapshot, on a platform that is neither darwin nor linux — the fleet
snapshot journals no `swapRate` key at all. Do not read an unreadable
darwin or linux probe this way: those still carry an unavailable `swap_io`
sample and therefore an unknown rate.

`llamactl supervisor status` (`readSupervisorStatus`,
`packages/fleet-supervisor/src/status-reader.ts`) reads only
`fleet-transition` and `fleet-pressure-status` entries, so its text and
`--json` output never shows swap. Use the journal filter above instead.

The older `node_mem.swap_in` and `swap_out` fields are raw `vm_stat` page
counts on macOS and always 0 on Linux. They are not bytes, and `swapRate`
never reads them.

Coverage: `packages/fleet-supervisor/test/swap-telemetry.test.ts`.

### Arguments, output and refusals of supervisor serve and tick

Part of #522. `llamactl supervisor serve [flags]` runs a continuous serve
loop until it is stopped. `llamactl supervisor tick [flags]` runs one tick
and exits, and `serve --once` does exactly the same, because the code sets
once = tick or `--once`. Every gated behaviour below follows that flag.

The wiring is `runSupervisor`, `parseFlags`,
`buildSupervisorLoopOptions`, `printLoopBanner` and `runSupervisorLoop` in
`packages/cli/src/commands/supervisor.ts`. The loop is
`startSupervisorLoop` in `packages/fleet-supervisor/src/loop.ts`. The
journal path is the one described in the section above. Help, unknown
subcommands and `--node` behave as they do for every supervisor subcommand;
they are not restated here.

The numeric flags are `--interval=` (in seconds; the banner shows
milliseconds), `--headroom-mb=`, `--compressor-mb=`, `--consecutive-ticks=`,
`--p95-degraded-ms=`, `--consecutive-errors=` and
`--consecutive-completion-errors=`. They accept only the
`--<flag>=<value>` form. A negative value refuses with
`supervisor: --<flag> must be finite non-negative (got <value>)` on stderr
and exit 2. A non-number, `Infinity` or `-Infinity` falls back silently to
the flag's default and never refuses. An empty value such as `--interval=`
reads as 0, and so does `--interval=0`. An interval of 0 runs ticks back to
back with no wait.

`--clear-ticks=` behaves differently. Any non-finite value, including a
non-number, refuses, and so does any negative value. The refusal is
`supervisor: clear-ticks must be finite non-negative` (no leading dashes, no
value) with exit 2; it never falls back to the default of 5.

Some input is silently ignored. A `--severity-threshold=<1|2|3>` value other
than 1, 2 or 3 keeps the current threshold: the default 2, or the value of an
earlier valid `--severity-threshold=`. A `--kind=ModelHost|ModelRun` value that
is neither keeps the current kind, which defaults to ModelHost; `--kind`
applies only to the `--workload=<name@url>` entries that come after it. A
`--workload=` value is split on its first two `@` characters. A value without
both a name and an endpoint is dropped without a message. An endpoint that
itself contains `@`, such as userinfo, is truncated without a message at its
own `@`. An argument that matches no supervisor flag is ignored. The audit
flags are parsed for serve and tick too, though they have no effect there:
`--limit=-1` refuses serve and tick with
`supervisor: --limit must be finite non-negative (got -1)` and exit 2, and
`--audit=<x>` prints
`supervisor audit: --audit is deprecated; use --audit-path` on stderr while
the flags are parsed. If `--no-workloads` and `--workload=`
are both passed, the workloads are dropped and stderr gets
`supervisor: warning — both --no-workloads and --workload= were passed;
--no-workloads wins, workloads ignored.`. This prints even with `--quiet`.

Startup workload resolution runs for serve and tick, once at startup, not on
every tick. It runs after flag parsing, so a flag refusal or the `--audit=<x>`
deprecation line comes first, but before every other startup line. For each
`--workload=` target, the URL check parses the deployed manifest as a
`ModelRun`, whatever `--kind` says. The deployed manifest's kind decides
proxy routing, not `--kind`. A deployed `ModelRun` manifest with
`useProxy: true` is probed through the internal proxy, even for a target
passed with `--kind=ModelHost`, and stderr gets
`[supervisor] workload=<name> routing via proxy <url> (was <endpoint>)`. A
deployed `ModelRun` manifest without `useProxy: true` keeps its configured
URL silently.

A target whose deployed manifest is a `ModelHost` always gets
`[supervisor] workload=<name> failed to read deployed spec (<message>); using
configured URL <endpoint>` at startup and keeps its configured URL, whatever
`--kind` says, because the `ModelRun` parse rejects it. This holds even when
the `ModelHost` spec sets `useProxy: true`: `ModelHost` `useProxy` is not
honored at supervisor startup today, a known gap. A missing or unreadable
manifest gets the same warning. `--quiet` suppresses none of these lines.

Startup output, all on stderr, comes in this order: the workload-resolution
lines from above, if any; then, in a continuous serve loop only,
`supervisor: source-staleness reload ARMED at <rev>`, or
`supervisor: source-staleness reload OFF` followed by its compiled-binary or
non-git hint (`--quiet` does not suppress this line, and tick and
`serve --once` never print it); then, unless `--quiet` is set, the banner;
then the no-workloads conflict warning, if it applies.

The banner's first line is
`supervisor: node=<node> interval=<ms>ms once=<true|false>
workloads=<workloads>`. `<workloads>` is a comma-separated list of
name@endpoint pairs with each endpoint redacted, or `(mem-only)` when there
are none. Next comes `supervisor: journal=<path>`. With
`--record-engine-throughput` it adds
`supervisor: engine-throughput=on (read-only /metrics + /slots per
ModelHost; direct endpoints only)`. When the executor is on it adds
`supervisor: executor=on auto=<true|false> threshold=<n>`, with
` executeId=<id>` appended when `--execute=` was given.

The executor is enabled by `--auto` or by `--execute=<id>`. After each tick
it prints one line per result,
`supervisor: executor: <status> proposal=<id> action=<type>`, with optional
` reason=<reason>` and ` exitCode=<n>` suffixes. Enable and disable actions
may also print `supervisor: executor: <message>`. `--quiet` suppresses all
of these executor lines.

What `--quiet` actually does is small. Despite the usage wording, there is no
per-tick stderr summary: the loop itself writes nothing to stderr on a normal
tick. `--quiet` suppresses only the banner and the executor lines. A tick
that throws is journalled as a `fleet-tick-error` entry. Only if that journal
write itself fails does stderr get
`supervisor: failed to write tick error journal entry: <message>`.

Source reload happens in a continuous serve loop only. After each tick, if
the running git revision has changed since startup, the loop journals
`fleet-source-stale` and prints
`supervisor: source revision changed since startup (was <rev>, now <rev>)`.
It does this once per transition, not on every tick. Once the change is
debounced, the line ends with ` — reloading` and the process exits 0 so
launchd restarts it. With `--no-reload-on-source-change` it warns and does
not exit. Tick and `serve --once` never check.

Stopping and exit: in a continuous serve loop, SIGINT and SIGTERM stop the
loop. Stopping is not immediate: the loop ends after the current tick or wait
finishes, which can take up to one interval, and then the command exits 0. Tick and `serve --once`
install no signal handlers and exit 0 after their single tick. A tick error
does not change the exit code.

Coverage: `packages/cli/test/supervisor-numeric-flags.test.ts` and
`packages/fleet-supervisor/test/loop.test.ts`.

### Supervisor swap observations

The supervisor's fleet snapshot carries host swap-page traffic in
`node_mem.swap_io`. Linux reads `pswpin` and `pswpout` from
`/proc/vmstat` and scales them by `getconf PAGESIZE`. macOS reads
`Swapins` and `Swapouts` from `vm_stat` and scales them by the page size in
its header. The result contains cumulative bytes, a source, an independent
observation timestamp in epoch milliseconds, and a status. Missing
counters or page-size evidence produce unavailable readings with null bytes.

The journal's `swapRate` records bytes per second over the two latest
consecutive observations from the same source. Each sample must be within
twice the greater of the supervisor interval and probe timeout. The first
sample, missing readings, stale readings and reset counters give an unknown
rate with a reason. This measures host-wide swap traffic in page bytes.
The existing pressure thresholds and routing decisions keep their existing
inputs.

### Arguments, output and refusals of fleet aggregator serve

Part of #522. `llamactl fleet aggregator serve [--once] [--db <path>]` polls
the fleet snapshot of every peer agent and writes it to the SQLite cluster
database that the supervisor and workload placement read. The parsing and
logging live in `runFleetAggregatorServe` in
`packages/cli/src/commands/fleet.ts`. Only `aggregator` followed by `serve`
reaches it: `fleet aggregator` alone, or followed by any other word, prints
`Unknown fleet subcommand: aggregator` and then the fleet usage on stderr,
and exits 1. The fleet usage lists
`aggregator serve [--once] [--db <path>]`, but the top-level
`llamactl --help` text (`packages/cli/src/bin.ts`) does not list it. There
is no help form: `--help`, `-h`, unknown flags and positionals after `serve`
are ignored, so `fleet aggregator serve --help` starts serving.

`--once` is matched as an exact token anywhere after `serve`. `--db` takes
the next token as the path (`parseFlagValue`), even when that token starts
with `--`, and the first `--db` wins. Only the separate-token form works:
`--db=<path>` is silently ignored, and so is a `--db` in last position; both
use the default path. The default is `~/.llamactl/fleet/cluster.db`
(`defaultAggregatorDbPath` in
`packages/fleet-supervisor/src/aggregator-db.ts`); it is built from the home
directory and does not read `DEV_STORAGE`. `openAggregatorDb` creates the
parent directory and sets a 15 s `busy_timeout`, so a write waits for a
concurrent reader instead of failing. Each write keeps the newest 200 rows
per node (`SNAPSHOT_RETENTION_PER_NODE`). The supervisor
(`packages/cli/src/commands/supervisor.ts`) and workload placement
(`packages/remote/src/workload/apply.ts`) always open the default path, so
they never see a database written with another `--db`.

Peers come from `listPeers` (`packages/core/src/config/peers.ts`): the agent
nodes of the current context's cluster that have an `https:` endpoint. The
command calls `listPeers` with no current node name, so it drops only the node
named `local` and any node whose endpoint is `inproc://local`. An agent node
with any other name and an `https:` endpoint is polled and gets rows in the
database, including the machine running the aggregator when its own node is
configured that way. With no configured cluster the peer list is empty and the
command still starts, with `peers=0`.

Every line goes to stderr and starts with an ISO-8601 timestamp; nothing is
written to stdout and there is no JSON form. The first line is
`<ts> fleet aggregator: serving db=<path> peers=<n> commit=<commit>`, where
`<commit>` is the commit the running code was loaded from, or `unknown`
when it cannot be read. This line is printed before the database is opened,
so it appears even when the open fails. After each write cycle the set of
stale peers is compared with the previous cycle. A line is printed only
when the set or a reason changed:
`<ts> fleet aggregator: all <n> peers fresh`, or
`<ts> fleet aggregator: stale peers: <node> (<reason>), ...` sorted by node
id. The first cycle always prints one of the two. A failed fetch gives its
error as the reason, for example `peer <node> returned <status>` for a reply
other than 200 or 204, or `peer <node> snapshot timed out after 8000ms`
after the default 8 s fetch timeout
(`packages/fleet-supervisor/src/peer-fetch.ts`). A 204 reply gives
`empty snapshot`, and a peer with no recorded error, such as one whose
snapshot is older than 90 s, gives `stale`. A row that fails to write prints
`<ts> fleet aggregator: snapshot write failed for node <node>: <message>`,
and the other rows are still written.

With `--once` the command polls every peer once, in parallel, writes each
fetched snapshot, prints the start line and one stale-set line, closes the
database and exits 0. It exits 0 even when every peer is stale or a write
failed, so read the stale-set line rather than the exit code.

Without `--once` it runs until it is signalled. `FleetAggregator`
(`packages/fleet-supervisor/src/aggregator.ts`) polls every peer at start
and then every 30 s, skipping a peer fetched less than 30 s before. The
write and the stale-set check run on their own 30 s timer, so the first
write lands about 30 s after start. A snapshot not refreshed for 90 s is
reported stale. When a fetch fails, the peer's last good snapshot is kept
and written again each cycle. `writeSnapshot` keeps its `received_at` when
the stored JSON is identical, so readers that filter on freshness still drop
it. SIGINT or SIGTERM stops both timers, closes the database without a final
write and exits 0.

An error that escapes the command, such as a `--db` path that cannot be
opened as a database, is not caught: it ends in an uncaught error and a
non-zero exit after the start line. Under launchd the aggregator runs as
`com.llamactl.fleet-aggregator`, one of the `CONTROL_PLANE_LABELS` in
`packages/remote/src/infra/services.ts` that
`llamactl infra restart-control-plane` restarts.

Coverage: `packages/cli/test/fleet.test.ts`,
`packages/fleet-supervisor/test/aggregator.test.ts`,
`packages/fleet-supervisor/test/aggregatorDb.test.ts` and
`packages/fleet-supervisor/test/peer-fetch-timeout.test.ts`.

### Arguments, output and refusals of supervisor status

Part of #522. `llamactl supervisor status [flags]` reads the supervisor
journal and reports the pressure state for each node. It never reports
swap (see the swap sections above). The command wiring lives in
`runSupervisorStatus` and `renderStatusNode` in
`packages/cli/src/commands/supervisor.ts`; the journal reading is
`readSupervisorStatus` in `packages/fleet-supervisor/src/status-reader.ts`.

`runSupervisor` handles help and exit codes. `llamactl supervisor` with no
subcommand prints the usage on stdout and exits 1. `-h` or `--help`
anywhere (as the subcommand itself or among later arguments) prints the
usage on stdout and exits 0. Any other unknown subcommand prints
`Unknown supervisor subcommand: <subcommand>` and then the usage on stderr,
and exits 1. A flag value that throws during flag parsing prints its
message on stderr and exits 2.

Flag parsing (`parseFlags`) is shared with serve, tick and audit, so status
parses every supervisor flag. Valued flags accept only the
`--<flag>=<value>` form: `--limit 5` leaves the limit at its default, and
the `5`, like any other unknown argument or positional, is silently
ignored. `--limit=<n>` sets how many recent pressure-status entries are
kept per node; `--limit=0`, or a value that is not a number, falls back to
the default of 20, and a negative value refuses with
`supervisor: --limit must be finite non-negative (got <value>)` and exit 2.
Because every flag is parsed, `supervisor status --interval=-1` also refuses
with `supervisor: --interval must be finite non-negative (got <value>)` and
exit 2.

`--clear-ticks=` given a negative value, or one that is not a finite
number, refuses with `supervisor: clear-ticks must be finite non-negative`
and exit 2; an empty value reads as 0 and is accepted.
`--journal=<path>` picks the journal; otherwise `defaultFleetJournalPath`
is used, as described in the swap sections.

Only entries whose `node` equals the selected node are read. The selected
node defaults to `local`, which is also the default node label a serve loop
journals under. `--node <name>` (also `--node=<name>` and `-n <name>`) is
a llamactl-global flag: `extractGlobalFlags` in
`packages/cli/src/dispatcher.ts` takes it out of argv before the subcommand
runs, and `runSupervisor` then applies it as the filter. `--node all` is
not a fan-out here: it filters for a node literally named `all`, so it
normally prints `No entries found in journal: <path>`.

Journal reading takes only `fleet-transition` entries with `subjectKind`
`node` (signal `pressure` -> HIGH, `pressure-cleared` -> NORMAL) and
`fleet-pressure-status` entries, and unparseable lines are skipped. A
pressure-status entry newer than the node's last transition overrides the
node's state. A missing journal yields no nodes. A journal path that exists
but cannot be read — for example a directory (`EISDIR`) or a file without
read permission — is not caught: `readSupervisorStatus` only checks that
the path exists before streaming it, and `packages/cli/src/bin.ts` calls
`runSupervisor` with no catch, so the command ends with an uncaught error
and exit 1.

In text output, with no nodes it prints `No entries found in journal: <path>`
and exits 0; this also happens when the journal exists but holds no
matching entry. Nodes are sorted by node name. A NORMAL node prints
`node <name>: NORMAL (no recent pressure event)` and a blank line, and
nothing else, even when it has recent entries. A HIGH node prints
`node <name>: HIGH for <minutes>m (since <enteredAt>)`, where the minutes
are whole minutes since enteredAt, or 0 when enteredAt is unparseable.
Three detail lines follow, each indented two spaces:
`clear progress: <ticks>/<needed>`, then
`free_mb=<n> (breach: yes|no) compressor_mb=<n> (breach: yes|no)`, then
`last <k> pressure-status:`. Then comes one line per recent entry, indented
four spaces, newest first and at most the limit. Each line holds the local
24-hour time `<HH:MM:SS>`, `free=<n>`, `comp=<n>`, `clear=<ticks>/<needed>`
and `hits=<hits>`, separated by two spaces; `<hits>` is `headroom`,
`compressor`, `headroom,compressor` or `(none)`. A blank line follows.
When a node has no pressure-status entry yet, `clearTicksNeeded` is 5
(`DEFAULT_PRESSURE_THRESHOLDS` in `packages/fleet-supervisor/src/loop.ts`),
and the free, compressor and breach fields read 0 and no.

`--json` prints the report as compact JSON on one line,
`{"nodes":[...]}`; an empty or missing journal prints `{"nodes":[]}`. Each
node object carries `name`, `state`, `enteredAt`, `durationMs`,
`consecutiveClearTicks`, `clearTicksNeeded`, `free_mb`, `compressor_mb`,
`headroomBreach`, `compressorBreach` and `recent` (newest first). Once
flags parse, status exits 0 in both forms when the journal is missing or
readable; the unreadable-journal case above is the exception.

Coverage: `packages/cli/test/supervisor-status.test.ts` and
`packages/fleet-supervisor/test/status-reader.test.ts`.

### Reading `llamactl fleet journal-tail` output and arguments

Part of #522.

Usage: `llamactl fleet journal-tail [--journal <path>] [--type <kind>] [--limit <n>]`.
The command prints the tail of the fleet-supervisor journal that
`supervisor serve` and `supervisor tick` append to, as a built-in
alternative to the jq filter in the swap-observations section. It is wired by
`runFleetJournalTail` and `readJournalEntries` in
`packages/cli/src/commands/fleet.ts`. The default journal path comes from
`defaultFleetJournalPath` in `packages/fleet-supervisor/src/journal.ts`:
`$DEV_STORAGE/fleet-supervisor/journal.jsonl`, or
`~/.llamactl/fleet-supervisor/journal.jsonl` when DEV_STORAGE is unset. The
fleet usage lists journal-tail, but the top-level `llamactl --help` text does
not list journal-tail (`packages/cli/src/bin.ts`).

The flags are all parsed by `parseFlagValue` in
`packages/cli/src/commands/fleet.ts`. Only the separate-token form works:
`--journal=<path>` (and likewise `--type=`/`--limit=`) is silently ignored,
so the default journal is read. The first
occurrence of a flag wins. The next token is taken as the value even when it
starts with `--`, and a flag in last position reads as absent. `--limit`
defaults to 20 when it is absent or empty, and its value goes through
`Number.parseInt`, so `5x` reads 5 and `2.9` reads 2. A limit of 0 or a
negative limit prints one entry, and a non-numeric limit prints the whole
journal. An empty `--type` means no filter. `--help`, `-h`, other flags and
positionals after journal-tail are ignored and the tail is printed. The
global `--node`, `-n`, `--context` and `--cluster-config` (the keys of
`GLOBAL_FLAG_FIELDS`) are removed by `extractGlobalFlags` in
`packages/cli/src/dispatcher.ts`, so `--node <name>` still reads this
machine's journal and never selects a remote journal. `-n` is the short form
of `--node`, not a count: `-n 5` takes 5 as a node name and the limit stays
at its default, so use `--limit 5` instead.

A missing journal prints nothing and exits 0. Otherwise the whole file is
read at once with `readFileSync`. Blank lines are skipped. Every other line
is trimmed. A line that parses as JSON supplies its `ts`, `kind` and `node`;
a line that is not JSON, or that is JSON `null`, is kept without them. The
`--type` filter is a strict equality on `kind` and runs before the limit, so
the output is the last N matching entries in file order. Lines that are not
JSON never match a `--type`, not even `--type unknown`.

Each entry prints as one stdout line in the form
`<ts> <kind> <node> <raw>`, with `-` for a missing ts or node, `unknown` for
a missing kind, and the trimmed original line as raw. There is no JSON form.
The command exits 0 when the journal is missing or readable. A `--journal`
path that exists but cannot be read (a directory, or no permission) makes
`readFileSync` throw uncaught, which ends in a stack trace and a non-zero
exit. A trailing global `--node`, `-n`, `--context` or `--cluster-config`
with no value is refused with `--node requires a value` (or the same message
naming that flag), and the CLI exits 1 before journal-tail runs.

Coverage: `packages/fleet-supervisor/test/journalSchema.test.ts`.

### Running the eval matrix for an arm

Run the matrix from the repo root with
`bun packages/eval/src/matrix/cli.ts --models <json> --workloads <names>`. The
optional flags are `--out-db <path>`, `--concurrency <n>`,
`--report md|csv|both`, `--report-out <path>`, `--run-id <id>`,
`--report-all-runs` and `--corpus-override workload=path[,...]` (`parseArgs`,
`packages/eval/src/matrix/cli.ts`).

`--out-db` defaults to `packages/eval/results/matrix.db`, and that path is
relative to the working directory, so the same command run from another
directory writes a different db. `--concurrency` defaults to 1, and an empty
value also falls back to 1. Its value is read with
`Number.parseInt(value, 10)`, which keeps the leading integer and drops the
rest, so `2.5` runs as 2 and `3x` runs as 3; the run refuses when that leading
integer is missing or outside 1 to 8. `--workloads` is a comma-separated list of known names
(`getKnownWorkloads`): `code-humaneval`, `code-mbpp`, `kv-warm-bench`,
`memory-efficacy-binary`, `memory-efficacy-4way`,
`memory-efficacy-4way-balanced`, `memory-recall`, `project-brief-gen`,
`reasoning-arc`, `reasoning-gsm8k`, `reasoning-mmlu-pro`,
`task-refiner-rubric`, `tool-call-grammar`.
`--run-id <id>` names the run; without it the id is the start time in ISO form
plus 8 hex characters (`runMatrix`, `packages/eval/src/matrix/runner.ts`).

Each refusal prints the error message on stderr and exits 1, and the order
below is the order the checks run. `parseArgs` first walks every argument
(`assertMatrixRunFlags`, `packages/eval/src/matrix/cli.ts`) before it reads any
value. It refuses `unknown flag '<arg>'` for a `--` token that is not one of the
flags above; only the `--flag value` form is read, so a `--flag=value` spelling
is also refused as an unknown flag. It refuses `unexpected argument '<arg>'` for
a token that does not start with `--`. It refuses `missing value for <flag>`
when a valued flag is last or the next token starts with `--`. It refuses
`<flag> given more than once` for a repeated flag, `--report-all-runs` included.
As a result, a mistyped `--out-db` no longer writes to the default db, and a
valueless `--report-out` no longer swallows the next flag. A blank or
whitespace-only value for `--out-db`, `--run-id` or `--report-out`
(`MATRIX_RUN_NON_BLANK_FLAGS`) also refuses with `missing value for <flag>`: a
blank `--out-db` would open a temporary database that keeps nothing after the
run, a blank `--run-id` would store the cells under an empty id that the report
filter reads as every run, and a blank `--report-out` would only be refused
after the cells are written. Any other empty value is still read as given. Then it refuses `unknown report format: <value>` for a
`--report` value other than `md`, `csv` or `both`, then `--concurrency must be an integer between 1 and 8`, then
`--run-id and --report-all-runs are mutually exclusive`, then the usage line
when `--models` or `--workloads` is missing. It then parses
`--corpus-override`, refusing
`--corpus-override entry must be workload=path, got: <entry>` for an entry with
no `=`, and
`--corpus-override has duplicate entry for workload: <workload>` when one
workload is listed twice.

`loadModels` then reads the `--models` file and validates every entry before
any other model-file check runs. A per-entry field error refuses as
`invalid ModelSpec: ...`, so an engine outside `llamacpp`, `omlx`, `gufo` and
`kapitsa` refuses as `invalid ModelSpec: unknown engine <engine>`, and
`managed: true` on an engine eval never boots refuses as
`invalid ModelSpec: engine <engine> is not managed by eval; set managed=false
and run the server externally` (`isExternalOnlyEngine`,
`packages/eval/src/matrix/types.ts`). So `gufo` and `kapitsa` specs cannot set
`managed: true`. Because validation runs first, a quarantined entry with an
invalid field refuses as `invalid ModelSpec`, not as quarantined.

Only then comes `--models points to an empty list (<path>); nothing to bench`,
and then `refusing to run quarantined models spec <path>`, which lists each
quarantined entry with its reason. Last, `assertUniqueModelNames` refuses
`refusing to run models spec <path>: duplicate model names <names>` when two
entries share a `name`, listing each repeated name once in first-appearance
order; names are compared exactly, so `m1` and `M1` are distinct. Matrix cells,
row details and provenance are keyed by run id and model name, so without this
refusal a later entry, such as the same GGUF named once per engine, would
overwrite an earlier entry's results in the db.

Next `resolveWorkloads` refuses `unknown workload: <name>` for a name the
matrix does not know, then
`--corpus-override references workload <name> which is not in --workloads`
when an override names a workload the run did not ask for.

All of this happens before the matrix db is opened, so none of the refusals
above opens or writes the db.

On success the command prints `runId=<id> cellsWritten=<n>` on stdout, followed
by `report-mode=all-runs` when `--report-all-runs` is set. `--report md` or
`--report csv` writes the `--report-out` path as given, and `--report both`
writes `<path>.md` and `<path>.csv`. The exception is `--report` without
`--report-out`: it refuses with `--report-out is required when --report is set`
after the run's cells are already in the db, and it then prints no `runId=`
line, so the operator reads the run id from the db or reruns with
`--report-out`.

`-h` or `--help` prints the usage on stdout and exits 0.

For how a cell that scored no rows reads in a report, see Unscored matrix
cells for an arm; for the provenance table at the end of a markdown report, see
Provenance in a matrix report.

### Unscored matrix cells for an arm

A matrix cell is unscored when its `n_rows` is 0 or less.

The matrix runner writes such a cell in four cases. When a model or judge
boot fails or is refused, including a pre-launch gate refusal,
`recordBootError` stores `n_rows` 0, `primary_metric_value` 0, `errors`
1 and `per_class_metrics_json` `{"error":"<reason>"}`. The reason is
`model boot failed: <first line of the boot error>` for a model and
`judge <judge> boot failed: <first line of the boot error>` for a judge
(verify `bootErrorReason` at `packages/eval/src/matrix/runner.ts`).
When a corpus fails to load, `runWorkloadCell` stores `n_rows` 0,
`primary_metric_value` -1 and `per_class_metrics_json`
`{"error":"corpus_load_failed"}` (verify
`packages/eval/src/matrix/runner.ts`).
When the corpus file loads but yields no rows, `runWorkloadCell` sends no
inference request and stores `n_rows` 0, `primary_metric_value` 0,
`errors` = corpus parse errors, and `per_class_metrics_json`
`{"error":"corpus has no rows"}` for an empty corpus, or
`{"error":"every corpus line failed to parse as JSON (<n>)"}` when all
<n> lines fail JSON.parse. The cell therefore reads `no rows scored
(corpus has no rows)` and not a bare `no rows scored` (verify
`packages/eval/src/matrix/runner.ts`).
When every corpus row fails inference (each chat request throws, e.g.
`HTTP <status>: <body>`), `runWorkloadCell` stores `n_rows` 0,
`primary_metric_value` 0, `errors` = corpus parse errors plus failed
rows, and `per_class_metrics_json`
`{"error":"inference failed on every corpus row (<n>): <first line of the first inference error>"}`.
The cell therefore reads `no rows scored (inference failed on every
corpus row (<n>): ...)` instead of a scored 0, and never counts as
promotion evidence, while a cell where at least one row scored keeps
its `n_rows` (the corpus row count) and its mean over the scored rows
(verify `packages/eval/src/matrix/runner.ts`).

The reason is truncated on purpose: only the first line of the boot error
is stored, so a llama-server stderr tail never lands on the cell. The
full text still goes to the `[matrix] failed to boot ...` warning. So a
boot error cell reads `no rows scored (model boot failed: <first line of
the boot error>)`, and a corpus failure reads
`no rows scored (corpus_load_failed)` (verify
`packages/eval/src/matrix/report.ts`).

`cellUnavailableReason` returns `no rows scored`, or `no rows scored
(<error>)` when `per_class_metrics_json` carries a non-empty string
`error`, so a boot error cell reads `no rows scored (model boot failed:
<first line of the boot error>)` and a corpus failure reads `no rows
scored (corpus_load_failed)`.

An unreachable gufo arm reads `no rows scored (model boot failed: model
<name>: engine gufo is not managed by eval and is not reachable at
<host>:<port>; run the server externally)`; that engine text is copied
byte-for-byte from `packages/eval/src/matrix/lifecycle.ts`.

The matrix CLI writes the report for the run it just ran with `--report
md|csv|both` and `--report-out <path>`, or for every run with
`--report-all-runs`. Each report renders `unavailable` for an unscored
cell's primary metric, latency and throughput, and keeps its errors
count (verify `packages/eval/src/matrix/cli.ts`).

The markdown report adds a `## Unavailable cells` section, between
`## Errors` and `## Per-workload winner`, with one `- <model> / <workload>:
<reason>` line per unscored cell, and omits the section when every cell
scored.

The CSV report adds one `unavailable_reason,<model>,<workload>,<reason>`
row per unscored cell after its `errors` rows, carrying the same reason as
the `## Unavailable cells` line and quoted like any other CSV field, and
adds none when every cell scored (verify `renderCsvReport`,
`packages/eval/src/matrix/report.ts`).

The per-workload winner skips unscored cells, and a workload where no cell
scored reads `- <workload>: unavailable (no cell scored any rows)`.

With `--report-all-runs` the report keeps the latest cell per model and
workload by `finished_at`, so a later unscored cell replaces an earlier
scored one.

These cells never count as promotion evidence; see Qualification and
promotion.

`bun packages/eval/src/matrix/diff.ts` renders `unavailable` for the
value, tps and p50_ms of an unscored cell and, in markdown, sorts it
after the scored cells of its workload. `--format json` keeps the raw
numeric fields (verify `packages/eval/src/matrix/diff.ts`).

Without `--all-runs` the diff keeps the latest cell per model and
workload by `started_at`, scored or not.

The markdown diff also says why each cell is unavailable: after the
table it adds an `Unavailable cells:` block with one `- <model> /
<workload>: <reason>` line per unscored cell, in table order, and omits
the block when every cell scored. The reason uses the same text as the
report's `cellUnavailableReason`, computed by `unscoredCellReason`
(verify `packages/eval/src/matrix/cell-unavailable-reason.ts`), for
example `no rows scored (model boot failed: <first line of the boot
error>)` (verify `loadCells` and `renderMd`,
`packages/eval/src/matrix/diff.ts`). `--format json` carries the same
text as `unavailable_reason` on an unscored cell and omits the key on a
scored one. The diff CSV has no reason column.

### Matrix diff flag refusals

`bun packages/eval/src/matrix/diff.ts` takes `--db`, `--models`,
`--workloads` and `--format` as `--flag value` or `--flag=value`, plus the
bare `--all-runs` switch (`parseArgs`, `packages/eval/src/matrix/diff.ts`).
An unknown flag exits 1 with `diff: unknown flag '<arg>'`. A bare argument
exits 1 with `diff: unexpected argument '<arg>'`. A flag with no value, an
empty value, or another `--` flag where its value should be exits 1 with
`diff: missing value for <flag>`. A flag given twice exits 1 with
`diff: <flag> given more than once`. `--all-runs=<x>` exits 1 with
`diff: --all-runs takes no value`. So a mistyped `--model` no longer diffs
every model, and a valueless `--db` no longer reads the default store.
`--models ,,` still means no model filter.

### Reading matrix diff output, arguments and exit codes

Part of #522. The matrix diff has no llamactl subcommand: `llamactl eval` has
the `run`, `report`, `leaderboard`, `perf` and `perf-diff` subcommands
(`runEval`, `packages/cli/src/commands/eval.ts`), and none of them runs it.
Run it from the repo root as
`bun packages/eval/src/matrix/diff.ts [--db <path>] [--models <m1,m2,...>] [--workloads <w1,w2,...>] [--format md|csv|json] [--all-runs]`.
It takes no positional argument and has no help flag, so `--help` exits 1 with
`diff: unknown flag '--help'` (see Matrix diff flag refusals).

`--db` defaults to `packages/eval/results/matrix.db`, the same default as the
matrix run's `--out-db`, and that path is relative to the working directory.
The db is opened read-only, so a diff never writes to it.

`--models` and `--workloads` are comma-separated lists. Each name is trimmed
and empty names are dropped. Each list keeps only cells whose `model_name` or
`workload_name` matches a listed name exactly, and when both are given a cell
must match both. Without a list, every model or workload in the db is kept.
Names are not checked against the matrix's known workloads, so a misspelt
name just matches nothing.

`--format` defaults to `md`. Any other value than `md`, `csv` or `json` exits 1
with `diff: --format must be md|csv|json, got: <value>`. This check runs after
the flag-scan refusals.

Order and exit codes (`main`, `packages/eval/src/matrix/diff.ts`): argument
refusals print on stderr and exit 1. Next, a db path that does not exist exits
1 with `diff: db not found at <path>`, using the path as given. When the
filters leave no cell, it prints `diff: no cells matched the filter` on
stderr, nothing on stdout, and exits 2. Otherwise it prints the table on
stdout and exits 0. It is a side-by-side listing, not a regression gate: it
computes no verdicts and never exits 3, unlike the perf diff in Comparing perf
runs for an arm. Without `--all-runs` it keeps the latest cell per model and
workload by `started_at`, as stated in Unscored matrix cells for an arm, and
`--all-runs` keeps every cell.

Markdown, the default. The header row is
`| Workload | Model | n | Metric | Value | tps | p50_ms | err |`. Rows are
sorted by workload name. Within a workload, scored cells come first by
descending `primary_metric_value`, and ties and unscored cells go by model
name. Value prints with four decimals, tps with two decimals and p50_ms with
no decimals. Text cells go through `mdCell` (`packages/eval/src/matrix/md-cell.ts`),
which folds line breaks into one space and escapes backslashes and pipes. The
`Unavailable cells:` block described in Unscored matrix cells for an arm
follows the table. The Markdown table has no run id column.

CSV. The header is
`workload,model,n,metric,value,tps,p50_ms,errors,run_id,started_at`, and rows
are in load order (newest `started_at` first), not in the Markdown sort. A
field containing a comma, a double quote, a CR or an LF is quoted, with inner
quotes doubled (`csvField`, `packages/eval/src/matrix/diff.ts`). Number
formatting is the same as Markdown.

JSON. `--format json` prints `JSON.stringify(cells, null, 2)`, one array in
load order. Each object has `run_id`, `model_name`, `workload_name`, `n_rows`,
`primary_metric_name`, `primary_metric_value`, `throughput_tps`,
`latency_p50_ms`, `errors` and `started_at`, plus `unavailable_reason` on an
unscored cell only, as described in Unscored matrix cells for an arm.

### Provenance in a matrix report

Every matrix run collects provenance for each model through `collectEvalProvenance` and stores it in the `matrix_provenance` table (`insertMatrixProvenance`, `packages/eval/src/matrix/store.ts`). The markdown report written with `--report md` or `--report both` ends with a `## Provenance` section (`renderMarkdownReport`, `packages/eval/src/matrix/report.ts`). It is loaded from that table for the report's run, or for every run with `--report-all-runs` (`writeReport`, `packages/eval/src/matrix/cli.ts`). Its table is headed `| Run | Model | Field | Value |` and lists one row per field, in the order of `PERF_PROVENANCE_DIFF_FIELDS` (`packages/eval/src/perf/diff.ts`). A null field renders `unavailable (<reason>)` with the reason recorded in `provenance.unavailable`, or `unavailable (not recorded)` when the row holds none; it never renders a guessed value. An empty `flags` list renders `(none)`. A model that has cells in the report but no provenance row, for example because provenance collection failed, gets a single `(all)` row reading `unavailable (not recorded)`. The section follows `## Unavailable cells` and `## Per-workload winner`, so it comes after the unscored-cell lines described in Unscored matrix cells for an arm. The runner collects provenance before it boots the model, so a model whose cells are unscored because its boot failed or was refused still has a provenance row. The CSV report carries no provenance.

### Launch flags in matrix provenance

The matrix runner builds each model's provenance input from its ModelSpec
(`matrixProvenanceInput`, `packages/eval/src/matrix/runner.ts`). The `flags`
field is the spec's `start_args` followed by its `extra_args`. Eval never
launches a `gufo` or `kapitsa` engine (`isExternalOnlyEngine`,
`packages/eval/src/matrix/types.ts`). It also never launches a spec without
`managed: true`: `ensureModelServing`
(`packages/eval/src/matrix/lifecycle.ts`) only adopts an engine that is
already serving. `loadModels` requires `extra_args`
(`validateModelSpec`, `packages/eval/src/matrix/cli.ts`), so for these specs
an empty list does not say how the engine was started. When such a spec
declares no flag tokens, `flags` is recorded null with
`ModelSpec <name> declares no launch flags (engine <engine> runs outside
eval)` for gufo and kapitsa. For any other engine it is recorded with
`ModelSpec <name> declares no launch flags (managed=false, so eval does not
launch it)` (`flagsUnavailableReason`,
`packages/eval/src/matrix/runner.ts`). The matrix report then renders
`unavailable (<reason>)` for the field instead of `(none)`. A spec that
lists flag tokens keeps them as declared flags. A `managed: true` spec keeps
its list even when it is empty, because eval boots the engine from that
spec. Provenance is collected before boot, so a `managed: true` spec whose
port is already answering still records its declared list.

### Context size in matrix provenance

`matrixProvenanceInput` (`packages/eval/src/matrix/runner.ts`) reads a context
size for the `llamacpp` and `gufo` engines only, through `lastCtxSize`: the
last `--ctx-size N`, `--ctx-size=N` or `-c N` in the spec's `start_args` then
its `extra_args`. A missing or non-positive value, for example `-c 0`, where
llama-server takes the context size from the model, records `ctx` null with
`ModelSpec <name> flags declare no positive --ctx-size/-c`. `lastCtxSize`
takes N only as a positive safe integer, so an all-digit value above 2^53-1
such as `-c 99999999999999999999` also records the
`ModelSpec <name> flags declare no positive --ctx-size/-c` reason.
The `omlx` and
`kapitsa` flags are never parsed for a context size and record
`engine <engine> context size is not read from ModelSpec flags; eval parses
--ctx-size/-c only for llamacpp and gufo`, even when they list `--ctx-size`
(`ctxUnavailableReason`, `packages/eval/src/matrix/runner.ts`).

`collectEvalProvenance` (`packages/eval/src/perf/provenance.ts`) records a
supplied `ctx` only when it is a positive safe integer; any other supplied
number records `ctx` null with
`context size <value> is not a positive safe integer`, which takes precedence
over a caller-supplied reason.

Coverage: `packages/eval/test/matrix-provenance-ctx-reasons.test.ts`,
`packages/eval/test/matrix-provenance-ctx-safe-integer.test.ts`,
`packages/eval/test/perf/provenance-ctx-safe-integer.test.ts`.

### Declared HF revision in matrix provenance

A matrix `ModelSpec` (`packages/eval/src/matrix/types.ts`) can declare the HF
commit its weights were pulled at with the optional field `hf_revision`.
`loadModels` reads the `--models` file and refuses a value that is not a string
matching `HF_COMMIT_RE` (`packages/eval/src/perf/provenance.ts`), via
`validateModelSpec` (`packages/eval/src/matrix/cli.ts`), with
`invalid ModelSpec: hf_revision must be a 40-character lowercase hex commit
hash`. The refusal happens while the specs are parsed, before the matrix db is
opened and before any model is booted. It is the same 40-character lowercase
hex shape that `--hf-revision` requires on eval perf and bench schedule add.

The runner copies a declared hash into the provenance input
(`matrixProvenanceInput`, `packages/eval/src/matrix/runner.ts`), and
`collectHfRevision` records it before it looks at the gguf path. So the
declared value wins over a revision derived from a `snapshots/<rev>/` path and
is never checked against that path: a spec with no GGUF path (omlx), or with a
gguf path outside the HF cache, still records `hf_revision`.

Without the field the fallback is unchanged. The revision is derived from the
last `snapshots/<rev>/` segment that is a 40-character commit. Otherwise it is
null with a reason: `gguf path is not under an HF snapshots/<rev>/ directory`,
the snapshot-directory reason, or `no GGUF path supplied; HF revision cannot be
derived`. An `omlx` spec without the field records
`engine omlx serves an MLX model directory, not a GGUF file; declare
hf_revision on the ModelSpec to record it` instead of the no-GGUF-path reason,
because omlx serves an MLX model directory rather than a GGUF file. The
`## Provenance` table of the matrix report then renders `unavailable
(<reason>)`.

Coverage: `packages/eval/test/matrix-provenance-declared-hf-revision.test.ts`.

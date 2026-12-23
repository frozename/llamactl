# libosmos inference workers

`engine: libosmos` runs `osmos-api` (mrsirg97-rgb/libosmos v0.5.5 @934b51b9,
ROCm/HIP) as a tier-1 `ModelHost`: it goes through the same process lifecycle,
readiness probe, route registry, HTTPS agent and forwarding proxy as the other
engines. The command contract was checked against v0.5.5 @934b51b9; qualify any
other version before deploying it. Tier-0 arms that speak the `llama-server` CLI
stay `engine: llamacpp`.

## Binary and endpoint

The binary must be an existing absolute path named `osmos-api`, so persisted
process identity can corroborate it during status and teardown. The endpoint
host must be exactly `127.0.0.1`: osmos-api binds IPv4 through `inet_pton`, so
`localhost` and `::1` are refused even though other engines accept them.

osmos-api starts the model by exec-ing `osmos-serve` from the directory of its
own resolved binary, with any symlink followed, and `--engine` is adapter-owned,
so `osmos-serve` must be an executable regular file beside the real `osmos-api`,
not merely beside the path a manifest names. A missing, non-regular or
non-executable `osmos-serve` is refused at `validateSpec`, before the manifest is
saved or a prior host is reaped.

`osmos-api` itself must be an executable regular file, with any symlink followed:
a directory or a non-executable file is refused at `validateSpec`, before the
manifest is saved or a prior host is reaped. It is checked before its
`osmos-serve` sibling.

## Model and identity

- Exactly one hosted model, and its `rel` must name a `.gguf` file.
- A split model's `rel` must name its first shard (`-00001-of-NNNNN.gguf`, where NNNNN is the zero-padded shard count): osmos-api reads the tokenizer and architecture from that one file's header and finds the sibling shards by name, so any other shard, or a shard count of zero, is refused at `validateSpec` and again at launch.
- The model file's GGUF header must declare a `general.architecture` that osmos-api has a chat dialect for, `deepseek41` or `qwen4exp`: a header that names any other architecture is refused before the manifest is saved or a prior host is reaped, and again at launch. A file whose header cannot be read is left to osmos-api.
- The `rel` must stay lexically inside the models dir. An absolute `rel`, or one
  that walks out with `..`, is refused at `validateSpec` — before the manifest is
  saved or a prior host is reaped — and the file's existence is checked again at
  launch.
- A missing model file, or a `rel` that names anything other than a regular file
  (symlinks followed), is refused by the launch preflight before the manifest is
  saved or a prior host is reaped, and again at launch before `osmos.json` is
  written.
- The pack is the `rel` basename without `.gguf`, and it must be 1-63 bytes.
- osmos-api advertises the model as `osmos-<pack>`. The readiness probe folds
  that id back to `<pack>.gguf`, which is the hosted `rel` basename, so the
  ownership check accepts the process that is serving our model.
- LoRA and `hostedModels[].dflash` are refused; osmos-api has no such settings.
- The models root is `LLAMACTL_MODELS_DIR`, falling back to `LLAMA_CPP_MODELS`.
  For libosmos the agent fills `LLAMA_CPP_MODELS` from `resolveEnv()` — the same
  root admission and the catalog `installed` check use — so an agent env that
  does not export it still launches.

## Config and launch

At `prepareLaunch` the adapter writes `.osmos/osmos.json` under the workload
runtime directory (`<runtime>/workloads/<name>/.osmos`), which it creates and
holds at mode 0700. The file is replaced atomically: a same-directory temp file
written with mode 0600, then renamed over the target. It is never written
through a symlink or a hard link, and a concurrent capacity reader never sees a
torn config. A `.osmos` that is already a symlink, live or dangling, or anything
other than a directory when launch starts is refused before anything is chmodded
or written.

`osmos.json` always carries `pack` (the `rel` basename without `.gguf`) and
`model` (the resolved absolute model path), plus the keys in the table below.

The adapter launches `osmos-api` with only `--config <path>`, `--host <host>`
and `--port <port>`. `--config`, `--host`, `--port` and `--engine` are
adapter-owned and are refused in `extraArgs`. `--overlay`, `-m`, `--model`,
`--eos` and `--temperature` are refused as not osmos-api settings, and so is
every other flag. A sanctioned flag may carry its value inline
(`--max-context=65536`) or as the next token, but a following flag token is never
taken as a value: `--picks --no-guess` is refused rather than silently paired.
A repeated flag is refused.

| `extraArgs` flag | `osmos.json` key                                             |
| ---------------- | ------------------------------------------------------------ |
| `--picks`        | `picks`                                                      |
| `--dspark`       | `drafter`                                                    |
| `--budget`       | `budget_gib`, or `drafted_budget_gib` when `--dspark` is set |
| `--max-context`  | `max_context`                                                |
| `--parallel`     | `parallel`                                                   |
| `--max-tokens`   | `max_tokens`                                                 |
| `--no-guess`     | `no_guess`                                                   |

`--max-context` is required. The rules the adapter applies before it writes
anything:

- The integer flags `--max-context`, `--parallel` and `--max-tokens` take a
  plain integer from 1 to 10,000,000.
- `--budget` takes a plain positive decimal number of GiB (`80`, `80.5`) or
  `"auto"` — no hex, no exponent, no sign, no leading zero and no surrounding
  whitespace. `"auto"` writes no budget key at all and leaves the choice to
  osmos-api.
- The asset flags `--picks` and `--dspark` take a path that is absolute or
  inside the models dir, and it must exist at launch. `--picks` must name a
  regular file (osmos-serve reads a ranking file); `--dspark` must name a
  directory (the drafter's directory, as the shipped DSpark assets are). Both
  are checked with symlinks followed before the manifest is saved or a prior
  host is reaped, and again at launch before `osmos.json` is replaced. A
  `--dspark` directory must also hold `dspark.json` and `dspark.bin` as
  regular files (symlinks followed), because osmos-serve loads the drafter's
  index and weights from them; a directory missing either is refused at the
  same two points.

osmos-api runs osmos-serve with its own env. With `OSMOS_SLOT_KEEP` set,
osmos-serve keeps conversations in `OSMOS_SLOT_DIR`, by default a `slots`
folder beside the model's shards in the shared models root, and prunes another
model/build identity's slots at start, so arms of the same rel would delete
each other's kept conversations. The adapter therefore points `OSMOS_SLOT_DIR`
at the workload's `.osmos/slots` and leaves `OSMOS_SLOT_KEEP` to the manifest.
Because spec.env is merged after engine overrides, a `spec.env`
`OSMOS_SLOT_DIR` still wins. The kept-slot store (up to `OSMOS_SLOT_GB`, 16 GiB by
default) therefore counts against the runtime dir's disk, so a manifest that
wants it on another volume or smaller sets `OSMOS_SLOT_DIR` and
`OSMOS_SLOT_GB` in `spec.env`.

## Readiness

The built-in gate is GET /health returning 200 with `{"status":"ok"}`, because
`/v1/models` answers before the weights are loaded. A declared readiness may
only add conditions to that gate — extra `expectJson` keys on the same path and
status — never replace it with an earlier or weaker signal; a probe on another
path, another status, or without the `status: ok` condition is refused. The
probe still reads `/v1/models` for the advertised id and reports ready only once
the health gate passes.

## Greedy-only serving

osmos-api decodes greedily: it answers 400 when `temperature` is not 0 or when
`top_p` is not 1, and it constrains `stop` and `n`. The proxy rewrites a libosmos
request before the body feeds the response-cache key and the upstream fetch:
`temperature` to 0, `top_p` to 1 and `n` to 1, and `stop` is dropped, so
generation runs past client stop strings — a semantic change accepted for a
benchmark arm, and never a silent one: every rewrite logs a `libosmos_greedy_rewrite`
line naming the workload and the rewritten fields.
An already-greedy body whose token caps are at most 999,999,999 stays
byte-identical, absent sampling keys are never added, and
null values, an empty `stop` list and a non-integer `n` are left alone because
osmos-api accepts them. The rewrite runs on the routed body, so it applies to
translated Messages and Responses requests too.

osmos-api reads the token cap — `max_completion_tokens`, or `max_tokens` when
that is absent or null — only as a non-negative JSON integer of at most nine
digits and answers 400 on a longer one, though it trims the cap to the context
that is left anyway. So on a libosmos route the proxy clamps an integer
`max_completion_tokens` or `max_tokens` above 999,999,999 to 999,999,999 and
names it in the same `libosmos_greedy_rewrite` line; an in-range, null,
negative or fractional cap is left for osmos-api to judge.

osmos-api also reads a top-level `thinking` whose `type` is `disabled` and
then answers in its plain mode, without reasoning. The Anthropic Messages
translation has no chat field for `thinking`, so when a `/v1/messages` request
on a libosmos route sets `thinking.type` to `disabled`, the proxy adds
`"thinking": {"type": "disabled"}` to the translated chat body and names
`thinking` in the same `libosmos_greedy_rewrite` line. An enabled or absent
`thinking`, a native chat body and every other engine are left as they are.

## Capabilities

`LIBOSMOS_PROXY_CAPABILITIES` advertises the `generate` operation only, served
on `/v1/chat/completions` (Anthropic Messages and OpenAI Responses are
translated to that endpoint), with text modalities only. There are no embeddings,
no token counting and no structured output. `tools` is true, but osmos-api
accepts only an absent, null or `auto` `tool_choice`, so the proxy refuses any
other `tool_choice` (`none`, `required` or a named function) with a 400
`unsupported-tool-choice` before forwarding, rather than letting osmos-api answer
it with a 400. Like the endpoint refusal below, an admitted libosmos arm on the
unified path gets this refusal rather than falling through to another arm.
Sessions and cancellation are proxy-side, the same as the legacy surface.
The capability gate rejects the libosmos arm for anything outside that surface,
so unified routing falls through to another arm of the same rel — a `llamacpp`
arm, where one is deployed — for embeddings, token counting and structured
output.

Anthropic Messages requests count too: an `output_config.format`, or the
deprecated top-level `output_format`, whose `type` is a string other than
`text` needs structured output, so the libosmos arm refuses it with
`unsupported-structured-output` instead of letting osmos-api ignore the schema.

osmos-api serves no other POST endpoint, so the proxy refuses any other endpoint
a request names for a libosmos route — `/v1/completions` or
`/v1/messages/count_tokens`, for example — with a 400 `unsupported-endpoint`
before osmos-api sees it. Route capabilities do not model endpoints, so a
unified request the libosmos arm admits gets the same refusal rather than
falling through to another arm.

Only `/v1/chat/completions` reaches osmos-api; `/v1/completions` and every other
untranslated endpoint are refused with `unsupported-endpoint` before forwarding.

## Capacity

osmos-api exposes no `/slots` and no `/metrics` endpoint, so the workload
observation reads capacity from the `osmos.json` the adapter wrote: `parallel`
(defaults to 1) is the slot count and `max_context` is the context length, and
each `parallel` lane is bounded by the full `max_context`. The reader keeps the
workload directory inside the runtime root and opens the config `O_NOFOLLOW`, so
a symlinked config yields no observation rather than an escaped read. The adapter
always replaces `osmos.json` through a same-directory temp file and a rename, so
the config it wrote has exactly one link: a hard-linked config, one with more than
one link, yields no observation either, and the HTTP slots fallback applies.

The reader also refuses a config osmos-api would not boot from, so it never
describes a server that cannot be running: an unknown or mistyped key, a missing
`pack`, `model` or `max_context`, a `pack` over 63 bytes, a `model`, `picks`,
`drafter` or `overlay` path that is empty or 4096 bytes or longer, a
non-positive `budget_gib` or `drafted_budget_gib`, or a config file of 1 MiB or
more yields no observation, and the HTTP slots fallback applies. A symlinked
workload directory or `.osmos` yields no observation either.

## Example manifest

```yaml
apiVersion: llamactl/v1
kind: ModelHost
metadata:
  name: libosmos-ds41-ud-iq1m
  labels:
    family: deepseek41
    llamactl.io/qualification: experimental
    llamactl.io/residency-group: z13-large-gpu
    llamactl.io/runtime-arm: libosmos-934b51b932be
    llamactl.io/backend: hip
spec:
  engine: libosmos
  node: z13
  enabled: false
  binary: /home/alex/strix-halo-bench/runtimes/libosmos-934b51b932be/src/bin/osmos-api
  endpoint:
    host: 127.0.0.1
    port: 8085
  hostedModels:
    - rel: DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf
  extraArgs:
    - --picks
    - osmos-evo-1017/3c6b0aeb256c/picks/UD-IQ1_M/osmos-picks.bin
    - --dspark
    - osmos-evo-1017/3c6b0aeb256c/dspark-iq2xs
    - --budget
    - "100"
    - --max-context
    - "65536"
    - --parallel
    - "1"
    - --no-guess
  resources:
    residentGiB: 100
    diskBackedGiB: 133.2
  readiness:
    path: /health
    expectStatus: 200
    expectJson:
      status: ok
  restartPolicy: Never
```

`--budget` is osmos-api's own weight budget in GiB (`budget_gib`, or
`drafted_budget_gib` when a drafter is set) while `resources.residentGiB` is
llamactl's residency reservation for the whole process — two different
envelopes, so size the reservation from a measured footprint rather than by
copying the flag.

`llamactl.io/residency-group: z13-large-gpu` is a declared-exclusive group, so a
second `loading`, `warming` or `ready` row in it is refused; that is why the
template ships `enabled: false` and why turning it on needs an operator window in
which no other group member is resident.

The control-plane CLI and the worker must both run a build whose engine schema
lists libosmos before this manifest applies — an agent on an older build refuses
the manifest, because its engine enum predates the arm.

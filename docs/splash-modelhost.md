# Offline Splash ModelHost

The adapter runs a locally installed Splash release with Bun on Apple Silicon
macOS. The release must contain its bundled interpreter, launcher, native
engine and release record. Supply absolute local directories with config.json
and regular safetensors files for both checkpoints. Provision the release and
model files separately before starting the host.

```yaml
apiVersion: llamactl/v1
kind: ModelHost
metadata:
  name: qwen4-local
spec:
  node: local
  engine: splash
  binary: /opt/splash/python/bin/python3
  endpoint: { host: 127.0.0.1, port: 18443 }
  apiKeyRef: env:SPLASH_LOCAL_KEY
  hostedModels:
    - rel: mlx-community/Qwen4-35B-A3B-4bit
  splash:
    modelDir: /opt/models/qwen4
    draftModelDir: /opt/models/qwen4-dflash2
  timeoutSeconds: 600
```

Set the referenced secret in the launch environment. For managed residency
declare the memory charge appropriate to the machine. The Qwen4 profile uses
Splash 1.9.0, a 4-bit MLX checkpoint with group size 64, a DFlash2 draft,
524,288 tokens, one slot, NVFP4 KV, FP32 recurrent state and up to 24 GiB
of persistent cache. Readiness requires the expected listener and an
authenticated model listing with the exact model ID and context size.
The adapter sets SPLASH_SPLIT_QWEN_CONTROL for builds supporting that
optional output parser patch. It does not install or patch the engine.
Validate reasoning boundaries with the chosen build before production use.

The second profile uses Splash 1.7.2, thinkingmachines/Inkling-2-Mini
NVFP4 and its DFlash2 draft. Omit apiKeyRef for this profile. It runs in
language-only mode with one slot and an 8,192-token context. Both profiles
require loopback and reject arbitrary extra arguments, environment
overrides and custom readiness checks. Stop the managed host before
replacing an executable or checkpoint in place.

### Mixed precision for Qwen4

To serve the oQ4e checkpoint, set hostedModels[0].rel to
`local/Qwen4-35B-A3B-oQ4e-mtp` and modelDir to a separate local directory
with the corresponding weights. Keep the same offline DFlash2 draft.
The MTP suffix describes the checkpoint. Splash uses DFlash2 for decoding.

The tested weight source is
[mlx-community oQ4e](https://huggingface.co/mlx-community/Qwen4-35B-A3B-oQ4e-mtp/tree/1818a053e7a73515b84be7661dd628c4db7e375f).
Stage its original safetensors shards, index, config, generation config and
preprocessor JSON files together with the compatible Qwen4 tokenizer.json,
tokenizer_config.json, merges.txt, vocab.json and chat_template.jinja from
[the 4-bit MLX conversion](https://huggingface.co/mlx-community/Qwen4-35B-A3B-4bit/tree/8f55c0174eea7d6ee46ccaefdc1b59b219800209).
Check hashes and compare rendered prompt tokens before switching.
The adapter checks representative 8-bit recurrent and attention projections
to catch a uniform 4-bit checkpoint under the mixed model ID.
Readiness requires the exact configured ID. Switching models requires
stopping the old host and updating the gateway target as well.

For Jundot/Qwen4-35B-A3B-oQ4h-mtp, point the model directory at the
oQh v2 checkpoint. The adapter checks v2 metadata and representative t6
attention projections. These checks do not authenticate the files. Verify
the hashes against a pinned revision before serving. Use an independent
prefix cache for each checkpoint. The draft remains DFlash2.

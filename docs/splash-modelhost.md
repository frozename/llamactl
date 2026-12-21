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

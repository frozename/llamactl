// llama.cpp reads these variables when -mu/-hf/-dr are missing from argv; the
// value replaces or re-downloads the -m model, so a boot that passed the #517
// exclusive residency-group gate for one artifact can still run a different one.
const LLAMA_CPP_MODEL_SOURCE_ENV = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
] as const;

// LLAMA_ARG_MODEL is overridden by the argv --model and LLAMA_ARG_HF_FILE is
// only used with a repo, so neither redirects the boot on its own.
export function llamaServerModelSourceEnvRefusal(
  modelPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const name of LLAMA_CPP_MODEL_SOURCE_ENV) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      return (
        `${name} is set in the environment; llama-server would load the model it names ` +
        `instead of ${modelPath}, the artifact the #517 exclusive residency-group gate checked`
      );
    }
  }
  return null;
}

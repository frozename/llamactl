// Part of #517: llama.cpp keeps the last model source it is handed, so a
// model-source flag in `server start -- extra-args` or `expose --extra-args`
// would boot llama-server from an artifact that the exclusive residency-group
// gate never resolved: that gate admits the workload on the rel behind
// <target>, and an override would load something else under that group's
// lease. The CLI refuses these flags before anything is saved or dispatched.
export const MODEL_SOURCE_FLAGS: readonly string[] = [
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-dr",
  "--docker-repo",
];

// llama.cpp accepts `--flag=value` and normalises '_' to '-' in '--' tokens,
// so both spellings are folded before the match.
function modelSourceFlagName(token: string): string {
  if (!token.startsWith("--")) return token;
  const eq = token.indexOf("=");
  const flag = eq === -1 ? token : token.slice(0, eq);
  return flag.replaceAll("_", "-");
}

// Exact names only, so `--model-draft`, `-md`, `-hfd`/`--hf-repo-draft`,
// `-ngl` and `--alias` stay legal. The scan is token-wise, so the first
// offender is the one reported.
export function modelSourceFlag(args: readonly string[]): string | null {
  for (const token of args) {
    const name = modelSourceFlagName(token);
    if (MODEL_SOURCE_FLAGS.includes(name)) return name;
  }
  return null;
}

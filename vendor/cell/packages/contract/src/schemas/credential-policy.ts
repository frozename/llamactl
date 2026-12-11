export function isDeniedFileBasename(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const folded = basename.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
  return (
    /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|credentials)/.test(folded) ||
    /\.(?:pem|ppk|p12|pfx)$/.test(folded) ||
    /^\.npmrc(?:\.|$)/.test(folded) ||
    [".netrc", ".git-credentials", ".pgpass", ".pypirc", ".dockercfg"].includes(folded)
  );
}

// All patterns are ASCII, so they match identically on UTF-8 text and on an atob byte string.
const credentialPatterns = [
  /(?<![A-Za-z0-9_-])(?:ll_agt_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)[A-Za-z0-9_]{20,}/,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/,
  // `[ ]` keeps the source free of the literal header, which secret scanners report as a key.
  /-----BEGIN PGP PRIVATE[ ]KEY BLOCK-----/,
  /-----BEGIN (?! )(?:[A-Z0-9]| (?=[A-Z0-9]))*(?<![A-Z0-9])PRIVATE KEY-----/,
  /(?<![A-Za-z0-9_-])AGE-SECRET-KEY-[A-Z0-9]+/,
  /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9_-])/,
];

export function hasNoCredentialContent(value: string): boolean {
  return !credentialPatterns.some((pattern) => pattern.test(value));
}

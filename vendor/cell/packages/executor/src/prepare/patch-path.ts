function isLiteralComponent(part: string): boolean {
  const folded = part.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
  return (
    part !== "" && part !== "." && part !== ".." && folded !== "node_modules" && folded !== ".git"
  );
}

export function isConfinedPatchPath(path: string): boolean {
  return !path.includes("\\") && !path.includes("\0") && path.split("/").every(isLiteralComponent);
}

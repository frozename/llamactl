// Markdown table cells cannot hold line breaks, and a value must keep its own
// backslashes distinct from the pipe escape, so escaping order is fixed (#521).

/** Fold every line break and the whitespace around it into a single space, then
 *  escape backslashes and pipes so one value stays in one Markdown table
 *  cell (#521). Folding runs first so CR/LF bytes are never escaped. JSON and
 *  CSV renderers do not go through this. */
export function mdCell(value: string): string {
  return value
    .replaceAll(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|");
}

export function isHandoffTargetClear(body: unknown, seat: string): boolean {
  if (
    typeof body !== "object" ||
    body === null ||
    !("handoffs" in body) ||
    !Array.isArray(body.handoffs)
  )
    return false;
  return body.handoffs.every((row: unknown) => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("to_agent" in row) ||
      typeof row.to_agent !== "string"
    )
      return false;
    const redirected = "redirected_to" in row ? row.redirected_to : null;
    if (redirected !== null && typeof redirected !== "string") return false;
    return row.to_agent !== seat && redirected !== seat;
  });
}

export interface IdMap {
  readonly container_id?: number;
  readonly host_id?: number;
  readonly size?: number;
}

export function parseJson(value: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(value)) as unknown;
}

export function parseProcMap(value: string): readonly IdMap[] | undefined {
  const rows = value
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  if (rows.some((row) => row.length !== 3 || row.some((entry) => !Number.isSafeInteger(entry))))
    return undefined;
  const maps: IdMap[] = [];
  for (const row of rows) {
    const container_id = row[0];
    const host_id = row[1];
    const size = row[2];
    if (
      container_id === undefined ||
      host_id === undefined ||
      size === undefined ||
      container_id < 0 ||
      host_id < 0 ||
      size < 1
    )
      return undefined;
    maps.push({ container_id, host_id, size });
  }
  return maps;
}

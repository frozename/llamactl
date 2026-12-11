function stringEnd(text: string, start: number, delimiter: RegExp): number {
  delimiter.lastIndex = start + 1;
  for (let match = delimiter.exec(text); match !== null; match = delimiter.exec(text)) {
    if (match[0] === '"') return delimiter.lastIndex;
    delimiter.lastIndex++;
  }
  throw new TypeError("Invalid JSON string");
}

function checkKey(
  text: string,
  start: number,
  end: number,
  keys: Set<string>,
  selected?: ReadonlySet<string>,
): void {
  let next = end;
  while (/\s/.test(text[next] ?? "")) next++;
  if (text[next] !== ":") return;
  const key = JSON.parse(text.slice(start, end)) as string;
  if (selected !== undefined && !selected.has(key)) return;
  if (keys.has(key)) throw new TypeError("Duplicate JSON key");
  keys.add(key);
}

function decode(text: string, selected?: ReadonlySet<string>): unknown {
  const value: unknown = JSON.parse(text);
  // JSON.parse has already checked the grammar. Scan only for object/member boundaries.
  const stack: (Set<string> | undefined)[] = [];
  const token = /["{}[\]]/g;
  const delimiter = /["\\]/g;
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    switch (match[0]) {
      case "{":
        stack.push(selected === undefined || stack.length === 0 ? new Set() : undefined);
        break;
      case "[":
        stack.push(undefined);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      default: {
        const end = stringEnd(text, match.index, delimiter);
        token.lastIndex = end;
        const keys = stack.at(-1);
        if (keys !== undefined) checkKey(text, match.index, end, keys, selected);
      }
    }
  }
  return value;
}

/** Decode JSON while rejecting duplicate object keys at every depth. */
export function decodeWireJson(text: string): unknown {
  return decode(text);
}

export function decodeDiscoveryJson(text: string, versionKeys: ReadonlySet<string>): unknown {
  return decode(text, versionKeys);
}

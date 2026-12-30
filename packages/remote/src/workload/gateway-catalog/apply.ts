import type { ApplyConflict, CompositeOwnership } from "./schema.js";

import { entrySpecHash } from "./hash.js";

type AnyEntry = Record<string, unknown> & { ownership?: CompositeOwnership | undefined };

export interface ApplyOpts<T> {
  kind: "sirius" | "embersynth";
  compositeName: string;
  derived: T[];
  current: T[];
}

export interface ApplyResult<T> {
  next: T[];
  changed: boolean;
  conflicts: ApplyConflict[];
}

const KEY_OF: Record<ApplyOpts<unknown>["kind"], string> = { sirius: "name", embersynth: "id" };

/**
 * Fields an operator may add to a composite-owned entry that no composite
 * derives (a Sirius served-model list). They are left out of the shape
 * comparison, so adding one does not block the owning composite's
 * re-apply, and they survive it.
 */
const OPERATOR_FIELDS: Record<ApplyOpts<unknown>["kind"], readonly string[]> = {
  sirius: ["serves"],
  embersynth: [],
};

function derivedShape(entry: AnyEntry, kind: ApplyOpts<unknown>["kind"]): AnyEntry {
  const out: AnyEntry = { ...entry };
  for (const f of OPERATOR_FIELDS[kind]) Reflect.deleteProperty(out, f);
  return out;
}

export function applyCompositeEntries<T extends AnyEntry>(opts: ApplyOpts<T>): ApplyResult<T> {
  const key = KEY_OF[opts.kind];
  const map = new Map<string, T>();
  for (const e of opts.current) {
    map.set(String(e[key]), e);
  }
  const conflicts: ApplyConflict[] = [];
  let changed = false;

  for (const d of opts.derived) {
    const k = String(d[key]);
    const existing = map.get(k);
    const newHash = entrySpecHash(d);

    if (!existing) {
      const next = {
        ...d,
        ownership: {
          source: "composite" as const,
          compositeNames: [opts.compositeName],
          specHash: newHash,
        },
      };
      map.set(k, next);
      changed = true;
      continue;
    }

    if (!existing.ownership) {
      conflicts.push({ kind: "name", name: k, detail: "operator" });
      continue;
    }

    const existingHash = entrySpecHash(derivedShape(existing, opts.kind));
    if (existingHash !== newHash) {
      conflicts.push({
        kind: "shape",
        name: k,
        detail: `existing shape (specHash=${existingHash}) does not match composite-derived shape (specHash=${newHash})`,
      });
      continue;
    }

    if (existing.ownership.compositeNames.includes(opts.compositeName)) {
      // Already owned by this composite + same shape → no-op.
      continue;
    }

    const next = {
      ...existing,
      ownership: {
        ...existing.ownership,
        compositeNames: [...existing.ownership.compositeNames, opts.compositeName].sort(),
        specHash: newHash,
      },
    };
    map.set(k, next);
    changed = true;
  }

  return { next: [...map.values()], changed, conflicts };
}

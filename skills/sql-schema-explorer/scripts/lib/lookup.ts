// Lookups and name handling shared by the scripts.
import type { ColumnKey, TableKey } from "./types.ts";

/** The map's value for `key`; a missing one is created, stored, and returned. */
export function getOrAdd<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const found = map.get(key);
  if (found !== undefined) return found;
  const value = create();
  map.set(key, value);
  return value;
}

/** The map's value for a key that this program itself stored. A miss is a bug here, never bad input. */
export function need<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`internal error: no entry for ${String(key)}`);
  return value;
}

/** The item at an index that the caller keeps in range. */
export function itemAt<T>(list: readonly T[], index: number): T {
  if (index < 0 || index >= list.length) throw new Error(`internal error: index ${index} of ${list.length}`);
  return list[index] as T;
}

/** Text after the last dot: `Order` from `Shop.Models.Order`. */
export const lastPart = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

/** `schema.Table.column` -> [`schema.Table`, `column`]. */
export const splitRef = (ref: ColumnKey): [TableKey, string] => {
  const dot = ref.lastIndexOf(".");
  return [ref.slice(0, dot), ref.slice(dot + 1)];
};
export const tableOfRef = (ref: ColumnKey): TableKey => ref.slice(0, ref.lastIndexOf("."));

/**
 * The fallback member of every open union: a variant this SDK version does not know yet.
 * The JSON is kept as-is, so it round-trips unchanged.
 */
export type UnknownVariant = { [key: string]: unknown };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Reports whether v is an object that has every `required` key and, for every
 * `[path, value]` constant, holds `value` at `path`. Generated type guards use it.
 */
export function matchShape(
  v: unknown,
  required: readonly string[],
  consts: readonly (readonly [readonly string[], unknown])[],
): boolean {
  if (!isObject(v)) return false;
  for (const k of required) {
    if (!(k in v)) return false;
  }
  for (const [path, want] of consts) {
    let cur: unknown = v;
    for (const seg of path) {
      if (!isObject(cur)) return false;
      cur = cur[seg];
    }
    if (cur !== want) return false;
  }
  return true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads a dotted path (`paginationContext.nextToken`) from a JSON value. */
export function getPath(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const seg of path.split('.')) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** Returns a copy of obj with value set at a dotted path; intermediate objects are copied, not mutated. */
export function withPath<T>(obj: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split('.');
  const base: Record<string, unknown> = isRecord(obj) ? { ...obj } : {};
  if (head === undefined) return obj;
  base[head] = rest.length === 0 ? value : withPath(base[head], rest.join('.'), value);
  return base as T;
}

/**
 * Iterates every item across pages. fetchPage gets undefined for the first page, then the
 * token read at tokenPath; it stops when the token is absent, empty or repeats.
 */
export async function* paginate<T>(
  fetchPage: (token: string | undefined) => Promise<unknown>,
  tokenPath: string,
  itemsPath: string,
): AsyncGenerator<T, void, undefined> {
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    const page = await fetchPage(token);
    const items = getPath(page, itemsPath);
    if (Array.isArray(items)) {
      for (const item of items) yield item as T;
    }
    const next = getPath(page, tokenPath);
    if (typeof next !== 'string' || next === '' || seen.has(next)) return;
    seen.add(next);
    token = next;
  }
}

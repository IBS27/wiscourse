// Convex hands every query result over as a brand-new object graph, even when
// one row out of thousands changed, or nothing did (a reconnect). Memoised rows
// compare props by identity, so without help they all re-render each time.
// `shareStructure` rebuilds the new result out of the previous one's objects
// wherever the two are deep-equal.

/** Row identity fields, tried in order when a list's rows have shifted. */
const ID_FIELDS = ["_id", "key", "id"] as const;

type Row = Record<string, unknown>;

/**
 * Returns a value deep-equal to `next` that reuses `prev`'s object identities
 * for every deep-equal sub-value; `prev` itself when the whole thing is equal.
 * Pure: neither argument is mutated. Only arrays and plain objects are merged;
 * anything else (other prototypes, differing types) is taken from `next`.
 */
export function shareStructure<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (typeof prev !== "object" || typeof next !== "object" || prev === null || next === null) {
    return next;
  }
  if (Array.isArray(next)) {
    return Array.isArray(prev) ? (shareArray(prev, next) as T) : next;
  }
  if (next instanceof ArrayBuffer) {
    return prev instanceof ArrayBuffer && sameBytes(prev, next) ? (prev as T) : next;
  }
  if (!isPlain(next) || Array.isArray(prev) || !isPlain(prev)) return next;
  return shareObject(prev as Row, next as Row) as T;
}

function shareArray(prev: unknown[], next: unknown[]): unknown[] {
  let same = prev.length === next.length;
  let out: unknown[] | undefined;
  let byId: Map<unknown, unknown> | undefined;
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    let candidate = prev[i];
    // After an insert or removal the same row sits at another index: when the
    // row at this index is a different one, find its old self by id.
    const field = idField(item);
    if (field !== undefined && !sameId(candidate, item as Row, field)) {
      byId ??= indexById(prev, field);
      candidate = byId.get((item as Row)[field]);
    }
    const shared = shareStructure(candidate, item);
    if (!Object.is(shared, prev[i])) same = false;
    if (shared !== item) {
      out ??= next.slice();
      out[i] = shared;
    }
  }
  return same ? prev : (out ?? next);
}

function shareObject(prev: Row, next: Row): Row {
  const keys = Object.keys(next);
  let same = keys.length === Object.keys(prev).length;
  let out: Row | undefined;
  for (const key of keys) {
    const before = prev[key];
    const value = next[key];
    const shared = shareStructure(before, value);
    if (!Object.is(shared, before) || (before === undefined && !Object.hasOwn(prev, key))) {
      same = false;
    }
    if (shared !== value) {
      out ??= { ...next };
      out[key] = shared;
    }
  }
  return same ? prev : (out ?? next);
}

function isPlain(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function idField(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  return ID_FIELDS.find((field) => field in item);
}

function sameId(candidate: unknown, item: Row, field: string): boolean {
  return (
    typeof candidate === "object" && candidate !== null && (candidate as Row)[field] === item[field]
  );
}

function indexById(list: unknown[], field: string): Map<unknown, unknown> {
  const map = new Map<unknown, unknown>();
  for (const item of list) {
    if (typeof item === "object" && item !== null && field in item) {
      map.set((item as Row)[field], item);
    }
  }
  return map;
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

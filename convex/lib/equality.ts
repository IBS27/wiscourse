// Deep structural equality matching Convex's value semantics (plain objects,
// arrays, primitives; an explicit `undefined` property equals an omitted one).

const hasOwn = Object.prototype.hasOwnProperty;

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const av = a[i];
      const bv = b[i];
      if (av !== bv && !sameValue(av, bv)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const lk = Object.keys(left);
  const rk = Object.keys(right);
  const llen = lk.length;
  const rlen = rk.length;

  // Fast path (~95% of doc comparisons): identical key count and insertion order.
  if (llen === rlen) {
    let i = 0;
    for (; i < llen; i++) {
      const k = lk[i];
      if (k !== rk[i]) break;
      const lv = left[k];
      const rv = right[k];
      if (lv !== rv && !sameValue(lv, rv)) return false;
    }
    if (i === llen) return true;
  }

  // General path: different key order or optional undefined keys.
  let matchedRightOwn = 0;
  for (let i = 0; i < llen; i++) {
    const k = lk[i];
    const lv = left[k];
    const rv = right[k];
    if (lv !== rv && !sameValue(lv, rv)) return false;
    if (hasOwn.call(right, k)) matchedRightOwn++;
  }
  if (matchedRightOwn === rlen) return true;
  for (let i = 0; i < rlen; i++) {
    const k = rk[i];
    if (right[k] !== undefined && !hasOwn.call(left, k)) return false;
  }
  return true;
}

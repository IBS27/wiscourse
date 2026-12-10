/** Value equality for normalized Canvas objects. Missing and undefined agree;
 * array order remains significant, and object insertion order does not. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key in left) {
    if (Object.prototype.hasOwnProperty.call(left, key) && !sameValue(left[key], right[key])) {
      return false;
    }
  }
  for (const key in right) {
    if (
      Object.prototype.hasOwnProperty.call(right, key) &&
      right[key] !== undefined &&
      !Object.prototype.hasOwnProperty.call(left, key)
    ) {
      return false;
    }
  }
  return true;
}

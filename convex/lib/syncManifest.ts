// Compact per-(user, table, course) content hash manifests.
// Lets sync replays verify unchanged rows and compute pruned IDs in 1 small
// document read (~1-3 KB) instead of scanning every full HTML document.

import { sha256 } from "@noble/hashes/sha2.js";
import type { Doc, TableNames } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import schema from "../schema";

const textEncoder = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function hashCanonical(value: unknown): string {
  const parts: string[] = [];
  serializeCanonical(value, parts);
  const bytes = sha256(textEncoder.encode(parts.join("")));
  // 16 bytes (128 bits) -> 32 hex chars; collision probability negligible.
  let out = "";
  for (let i = 0; i < 8; i++) out += HEX[bytes[i]];
  return out;
}

function serializeCanonical(value: unknown, out: string[]): void {
  if (value === undefined) {
    out.push("u;");
    return;
  }
  if (value === null) {
    out.push("n;");
    return;
  }
  const t = typeof value;
  if (t === "string") {
    out.push("s", String((value as string).length), ":", value as string, ";");
    return;
  }
  if (t === "number" || t === "boolean") {
    out.push(t[0], String(value), ";");
    return;
  }
  if (Array.isArray(value)) {
    out.push("[");
    for (let i = 0; i < value.length; i++) {
      serializeCanonical(value[i], out);
    }
    out.push("]");
    return;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length > 1) keys.sort();
    out.push("{");
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      if (v === undefined) continue;
      out.push(String(k.length), ":", k, "=");
      serializeCanonical(v, out);
    }
    out.push("}");
    return;
  }
  out.push("x;");
}

const schemaKeyCache = new Map<string, string[]>();

export function getSyncedSchemaKeys(table: TableNames): string[] {
  let keys = schemaKeyCache.get(table);
  if (keys !== undefined) return keys;
  const validator = (schema.tables as Record<string, { validator: { fields: Record<string, unknown> } }>)[table]?.validator;
  keys = Object.keys(validator.fields).filter(
    (key) =>
      key !== "syncedAt" &&
      key !== "userId" &&
      !(table === "courses" && (key === "verifiedInstructors" || key === "syllabusFacts")),
  );
  keys.sort();
  schemaKeyCache.set(table, keys);
  return keys;
}

const EMPTY_STR_HASH = hashCanonical("");
const UNDEF_HASH = hashCanonical(undefined);

function hashObjectExcluding(
  row: Record<string, unknown>,
  keys: readonly string[],
  exclude1?: string,
  exclude2?: string,
): string {
  const parts: string[] = ["{"];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === exclude1 || k === exclude2) continue;
    const v = row[k];
    if (v === undefined) continue;
    parts.push(String(k.length), ":", k, "=");
    serializeCanonical(v, parts);
  }
  parts.push("}");
  const bytes = sha256(textEncoder.encode(parts.join("")));
  let out = "";
  for (let i = 0; i < 8; i++) out += HEX[bytes[i]];
  return out;
}

export function hashSubmissionParts(
  submission: Doc<"assignments">["submission"],
): { subCoreHash: string; commentsHash: string } {
  if (submission === undefined) {
    return { subCoreHash: UNDEF_HASH, commentsHash: UNDEF_HASH };
  }
  const { comments, ...rest } = submission;
  return {
    subCoreHash: hashCanonical(rest),
    commentsHash: hashCanonical(comments),
  };
}

/**
 * Computes the persisted manifest entry string for a fully resolved row
 * (with all preserved fields already merged in).
 */
export function computeManifestEntry(
  table: TableNames,
  row: Record<string, unknown>,
): string {
  const keys = getSyncedSchemaKeys(table);
  if (table === "assignments") {
    const coreHash = hashObjectExcluding(row, keys, "submission");
    const { subCoreHash, commentsHash } = hashSubmissionParts(
      row.submission as Doc<"assignments">["submission"],
    );
    return `${coreHash}|${subCoreHash}|${commentsHash}`;
  }
  if (table === "pages") {
    const metaHash = hashObjectExcluding(row, keys, "body", "contentUnavailable");
    const unavail = row.contentUnavailable === true ? "1" : "0";
    const bodyHash = hashCanonical(row.body);
    return `${metaHash}|${unavail}|${bodyHash}`;
  }
  if (table === "discussions") {
    const prefix = row.isAnnouncement === true ? "A:" : "D:";
    return prefix + hashObjectExcluding(row, keys);
  }
  return hashObjectExcluding(row, keys);
}

/**
 * Checks whether an incoming Canvas row (which may omit preserved fields like
 * `submission`, `submission.comments`, or `pages.body`) produces ZERO changes
 * relative to a stored manifest entry.
 */
export function incomingMatchesManifest(
  table: TableNames,
  storedEntry: string | undefined,
  incoming: Record<string, unknown>,
): boolean {
  if (storedEntry === undefined) return false;
  const keys = getSyncedSchemaKeys(table);

  if (table === "assignments") {
    const p1 = storedEntry.indexOf("|");
    const p2 = storedEntry.indexOf("|", p1 + 1);
    if (p1 === -1 || p2 === -1) return false;
    const storedCore = storedEntry.slice(0, p1);
    const coreHash = hashObjectExcluding(incoming, keys, "submission");
    if (coreHash !== storedCore) return false;

    const submission = incoming.submission as Doc<"assignments">["submission"];
    if (submission === undefined) return true;

    const storedSubCore = storedEntry.slice(p1 + 1, p2);
    const storedComments = storedEntry.slice(p2 + 1);
    const { subCoreHash, commentsHash } = hashSubmissionParts(submission);
    if (subCoreHash !== storedSubCore) return false;
    if (submission.comments === undefined) return true;
    return commentsHash === storedComments;
  }

  if (table === "pages") {
    const p1 = storedEntry.indexOf("|");
    const p2 = storedEntry.indexOf("|", p1 + 1);
    if (p1 === -1 || p2 === -1) return false;
    const storedMeta = storedEntry.slice(0, p1);
    const storedUnavail = storedEntry.slice(p1 + 1, p2);
    const storedBody = storedEntry.slice(p2 + 1);

    const metaHash = hashObjectExcluding(incoming, keys, "body", "contentUnavailable");
    if (metaHash !== storedMeta) return false;

    if (incoming.body === undefined) {
      if (incoming.contentUnavailable !== undefined) {
        const wantUnavail = incoming.contentUnavailable === true ? "1" : "0";
        if (wantUnavail !== storedUnavail) return false;
      }
      if (incoming.contentUnavailable === true || incoming.lockedForUser === true) {
        return storedBody === EMPTY_STR_HASH;
      }
      return true;
    }

    const wantUnavail = incoming.contentUnavailable === true ? "1" : "0";
    if (wantUnavail !== storedUnavail) return false;
    return hashCanonical(incoming.body) === storedBody;
  }

  if (table === "discussions") {
    const prefix = incoming.isAnnouncement === true ? "A:" : "D:";
    if (!storedEntry.startsWith(prefix)) return false;
    return storedEntry.slice(2) === hashObjectExcluding(incoming, keys);
  }

  return storedEntry === hashObjectExcluding(incoming, keys);
}

/**
 * Checks if a standalone submission update (e.g. applySubmissionUpdate)
 * matches the stored assignment manifest entry.
 */
export function submissionMatchesManifest(
  storedEntry: string | undefined,
  update: NonNullable<Doc<"assignments">["submission"]>,
): boolean {
  if (storedEntry === undefined) return false;
  const p1 = storedEntry.indexOf("|");
  const p2 = storedEntry.indexOf("|", p1 + 1);
  if (p1 === -1 || p2 === -1) return false;
  const storedSubCore = storedEntry.slice(p1 + 1, p2);
  const storedComments = storedEntry.slice(p2 + 1);
  const { subCoreHash, commentsHash } = hashSubmissionParts(update);
  if (subCoreHash !== storedSubCore) return false;
  if (update.comments === undefined) return true;
  return commentsHash === storedComments;
}

const MAX_MANIFEST_CHUNK_ENTRIES = 2000;

export interface LoadedSyncManifest {
  docs: Doc<"syncManifests">[];
  entries: Map<number, string>;
}

export async function loadSyncManifest(
  ctx: MutationCtx,
  userId: string,
  table: TableNames,
  courseCanvasId: number,
): Promise<LoadedSyncManifest | null> {
  const docs = await ctx.db
    .query("syncManifests")
    .withIndex("by_user_table_course", (q) =>
      q.eq("userId", userId).eq("table", table).eq("courseCanvasId", courseCanvasId),
    )
    .collect();
  if (docs.length === 0) return null;
  docs.sort((a, b) => a.chunk - b.chunk);
  const entries = new Map<number, string>();
  for (const doc of docs) {
    for (let i = 0; i < doc.entries.length; i++) {
      const e = doc.entries[i];
      entries.set(e.id, e.hash);
    }
  }
  return { docs, entries };
}

export async function saveSyncManifest(
  ctx: MutationCtx,
  existingDocs: ReadonlyArray<Doc<"syncManifests">>,
  userId: string,
  table: TableNames,
  courseCanvasId: number,
  entries: ReadonlyMap<number, string>,
): Promise<void> {
  const flat: Array<{ id: number; hash: string }> = [];
  for (const [id, hash] of entries) {
    flat.push({ id, hash });
  }
  const chunkCount = Math.max(1, Math.ceil(flat.length / MAX_MANIFEST_CHUNK_ENTRIES));
  const writes: Array<Promise<unknown>> = [];
  for (let c = 0; c < chunkCount; c++) {
    const slice = flat.slice(c * MAX_MANIFEST_CHUNK_ENTRIES, (c + 1) * MAX_MANIFEST_CHUNK_ENTRIES);
    const existing = existingDocs[c];
    if (existing !== undefined) {
      writes.push(ctx.db.patch(existing._id, { chunk: c, entries: slice }));
    } else {
      writes.push(
        ctx.db.insert("syncManifests", {
          userId,
          table,
          courseCanvasId,
          chunk: c,
          entries: slice,
        }),
      );
    }
  }
  for (let c = chunkCount; c < existingDocs.length; c++) {
    writes.push(ctx.db.delete(existingDocs[c]._id));
  }
  if (writes.length > 0) await Promise.all(writes);
}

export async function patchManifestRows(
  ctx: MutationCtx,
  userId: string,
  table: TableNames,
  courseCanvasId: number,
  updates: ReadonlyArray<{ canvasId: number; row: Record<string, unknown> | null }>,
): Promise<void> {
  if (updates.length === 0) return;
  const loaded = await loadSyncManifest(ctx, userId, table, courseCanvasId);
  if (loaded === null) return;
  let dirty = false;
  for (const u of updates) {
    if (u.row === null) {
      if (loaded.entries.delete(u.canvasId)) dirty = true;
    } else {
      const entry = computeManifestEntry(table, u.row);
      if (loaded.entries.get(u.canvasId) !== entry) {
        loaded.entries.set(u.canvasId, entry);
        dirty = true;
      }
    }
  }
  if (dirty) {
    await saveSyncManifest(ctx, loaded.docs, userId, table, courseCanvasId, loaded.entries);
  }
}

export async function patchManifestRow(
  ctx: MutationCtx,
  userId: string,
  table: TableNames,
  courseCanvasId: number,
  canvasId: number,
  row: Record<string, unknown> | null,
): Promise<void> {
  await patchManifestRows(ctx, userId, table, courseCanvasId, [{ canvasId, row }]);
}

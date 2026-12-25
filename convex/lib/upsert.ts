// Generic upsert/prune for synced tables. Every synced table has the
// `by_user_canvasId` index on ["userId", "canvasId"] and a `syncedAt`
// column; per-(user, table, course) syncManifests avoid scanning full HTML
// documents on unchanged replays and prunes.

import type { TableNames, Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { IndexRange, WithoutSystemFields } from "convex/server";
import { sourceChanged } from "./courseSource";
import { touchInterpretation } from "./interpretationRevision";
import { removeSearchEntry, updateSearchEntry } from "./searchEntries";
import { sameValue } from "./equality";
import { isListSource, syncListSummary, removeListSummary, type ListSource } from "./listSummaries";
import { parseSyllabusFacts } from "./syllabusFacts";
import {
  computeManifestEntry,
  getSyncedSchemaKeys,
  incomingMatchesManifest,
  loadSyncManifest,
  saveSyncManifest,
} from "./syncManifest";
import { removePageSummary, syncPageSummary } from "./projections";

type UserCanvasIdRange = {
  eq(field: "userId", value: string): {
    eq(field: "canvasId", value: number): IndexRange;
  };
};
type UserCourseRange = {
  eq(field: "userId", value: string): {
    eq(field: "courseCanvasId", value: number): IndexRange;
  };
};
type UserRange = {
  eq(field: "userId", value: string): IndexRange;
};
type SyncedDoc = { _id: unknown; canvasId: number };

type SyncedTableNames = {
  [T in TableNames]: Doc<T> extends { syncedAt: number } ? T : T extends "calendarEvents" ? T : never;
}[TableNames];

/** Fields the caller supplies: the row minus what we fill in. */
export type UpsertRow<T extends SyncedTableNames> = Omit<
  WithoutSystemFields<Doc<T>>,
  "userId" | "syncedAt"
>;

export interface UpsertOptions<T extends SyncedTableNames> {
  /** Preloaded existing rows keyed by canvasId (avoids per-row DB lookups). */
  existingByCanvasId?: Map<number, Doc<T>>;
  /** When set, scopes manifest & pruning to this course. */
  courseCanvasId?: number;
  /** Delete rows in `courseCanvasId` (or all user rows for `courses`) not present in `rows`. */
  prune?: boolean;
  /** For discussions: prune only non-announcement rows in `courseCanvasId`. */
  pruneNonAnnouncements?: boolean;
}

export interface UpsertResult {
  deleted: number[];
  changedCount: number;
  changedCanvasIds: number[];
}

/**
 * Rows are normalized snapshots: omitted optional source fields are cleared.
 * Locally derived fields survive. Submission comments are the exception:
 * Canvas omits them in partial responses; an explicit [] clears them.
 * syncedAt records the last persisted content change, not a sync attempt.
 */
export async function upsertByCanvasId<T extends SyncedTableNames>(
  ctx: MutationCtx,
  table: T,
  userId: string,
  rows: ReadonlyArray<UpsertRow<T>>,
  beforeWrite?: (existing: Doc<T> | null, next: UpsertRow<T>) => Promise<void>,
  options?: UpsertOptions<T>,
): Promise<UpsertResult> {
  const now = Date.now();
  const courseActivity = new Map<string, boolean>();
  const folderPaths = table === "files" ? new Map<number, string | undefined>() : undefined;
  const changedCourses = new Set<number>();
  const schemaKeys = getSyncedSchemaKeys(table);
  const manifestCourseId =
    options?.courseCanvasId !== undefined
      ? options.courseCanvasId
      : table === "courses"
        ? 0
        : undefined;

  let existingMap = options?.existingByCanvasId;
  let loadedCourseRows: Doc<T>[] | undefined;
  let manifestDocs: Doc<"syncManifests">[] | null = null;
  let manifestEntries: Map<number, string> | undefined;
  let candidateRows: ReadonlyArray<UpsertRow<T>> = rows;
  let manifestDeleteIds: number[] | undefined;

  // Sharded manifest fast path (1 doc for <2000 rows): skip scanning full HTML documents on unchanged replays/prunes.
  if (existingMap === undefined && manifestCourseId !== undefined) {
    const loadedManifest = await loadSyncManifest(ctx, userId, table, manifestCourseId);
    if (loadedManifest !== null) {
      manifestDocs = loadedManifest.docs;
      manifestEntries = loadedManifest.entries;
      const dirty: UpsertRow<T>[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const canvasId = (row as unknown as SyncedDoc).canvasId;
        const stored = manifestEntries.get(canvasId);
        if (!incomingMatchesManifest(table, stored, row as Record<string, unknown>)) {
          dirty.push(row);
        }
      }
      candidateRows = dirty;

      if (options?.prune || options?.pruneNonAnnouncements) {
        const keep = new Set<number>();
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i] as Record<string, unknown>;
          if (options.pruneNonAnnouncements && r.isAnnouncement === true) continue;
          keep.add(r.canvasId as number);
        }
        manifestDeleteIds = [];
        for (const [id, hash] of manifestEntries) {
          if (options.pruneNonAnnouncements && hash.startsWith("A:")) continue;
          if (!keep.has(id)) manifestDeleteIds.push(id);
        }
      }

      // Ultra-fast path: 0 changed rows and 0 deleted rows -> 1 doc read, 0 writes!
      if (candidateRows.length === 0 && (manifestDeleteIds === undefined || manifestDeleteIds.length === 0)) {
        return { deleted: [], changedCount: 0, changedCanvasIds: [] };
      }

      // Point-lookup ONLY the dirty rows and rows to delete.
      const lookupIds = new Set<number>();
      for (const row of candidateRows) lookupIds.add((row as unknown as SyncedDoc).canvasId);
      if (manifestDeleteIds) {
        for (const id of manifestDeleteIds) lookupIds.add(id);
      }
      const idsArr = [...lookupIds];
      const fetched = (await Promise.all(
        idsArr.map((canvasId) =>
          ctx.db
            .query(table)
            .withIndex("by_user_canvasId", (q) =>
              (q as unknown as UserCanvasIdRange).eq("userId", userId).eq("canvasId", canvasId),
            )
            .unique(),
        ),
      )) as Array<Doc<T> | null>;
      existingMap = new Map();
      for (let i = 0; i < fetched.length; i++) {
        const doc = fetched[i];
        if (doc !== null) existingMap.set(idsArr[i], doc);
      }
    }
  }

  // Fallback / cold-start batch load when no manifest exists yet.
  if (existingMap === undefined) {
    if (options?.courseCanvasId !== undefined && (options.prune || options.pruneNonAnnouncements || rows.length >= 4)) {
      loadedCourseRows = (await ctx.db
        .query(table)
        .withIndex("by_user_course", (q) =>
          (q as unknown as UserCourseRange)
            .eq("userId", userId)
            .eq("courseCanvasId", options.courseCanvasId!),
        )
        .collect()) as Doc<T>[];
      existingMap = new Map(loadedCourseRows.map((r) => [(r as unknown as SyncedDoc).canvasId, r]));
    } else if (table === "courses" && (options?.prune || rows.length >= 4)) {
      loadedCourseRows = (await ctx.db
        .query(table)
        .withIndex("by_user", (q) => (q as unknown as UserRange).eq("userId", userId))
        .collect()) as Doc<T>[];
      existingMap = new Map(loadedCourseRows.map((r) => [(r as unknown as SyncedDoc).canvasId, r]));
    } else if (rows.length > 0) {
      const ids = rows.map((row) => (row as unknown as SyncedDoc).canvasId);
      const fetched = (await Promise.all(
        ids.map((canvasId) =>
          ctx.db
            .query(table)
            .withIndex("by_user_canvasId", (q) =>
              (q as unknown as UserCanvasIdRange).eq("userId", userId).eq("canvasId", canvasId),
            )
            .unique(),
        ),
      )) as Array<Doc<T> | null>;
      existingMap = new Map();
      for (let i = 0; i < fetched.length; i++) {
        const doc = fetched[i];
        if (doc !== null) existingMap.set(ids[i], doc);
      }
    } else {
      existingMap = new Map();
    }

    // Seed manifest entries from the full course/user scan so all future syncs hit the fast path.
    if (loadedCourseRows !== undefined && manifestCourseId !== undefined) {
      manifestEntries = new Map();
      for (const r of loadedCourseRows) {
        const rec = r as Record<string, unknown>;
        manifestEntries.set(rec.canvasId as number, computeManifestEntry(table, rec));
      }
    }
  }

  const changedCanvasIds: number[] = [];
  const postWrites: Array<Promise<void>> = [];
  let manifestDirty = manifestDocs === null && manifestEntries !== undefined;

  for (let rIdx = 0; rIdx < candidateRows.length; rIdx++) {
    const row = candidateRows[rIdx];
    const canvasId = (row as unknown as SyncedDoc).canvasId;
    const existing = existingMap.get(canvasId) ?? null;
    const fields: Record<string, unknown> = {};
    const incoming = row as Record<string, unknown>;
    for (let i = 0; i < schemaKeys.length; i++) {
      const key = schemaKeys[i];
      fields[key] = incoming[key];
    }
    if (table === "courses") {
      const previous = existing as Doc<"courses"> | null;
      const nextBody = fields.syllabusBody as string | undefined;
      if (previous !== null && previous.syllabusBody === nextBody && previous.syllabusFacts !== undefined) {
        fields.syllabusFacts = previous.syllabusFacts;
      } else {
        fields.syllabusFacts = parseSyllabusFacts(nextBody);
      }
    }
    if (table === "pages" && incoming.body === undefined) {
      const previous = existing as Doc<"pages"> | null;
      fields.body = incoming.contentUnavailable === true || incoming.lockedForUser === true
        ? "" : previous?.body;
      fields.contentUnavailable = incoming.contentUnavailable ?? previous?.contentUnavailable;
    }
    if (table === "assignments") {
      const previous = existing as Doc<"assignments"> | null;
      const submission = incoming.submission as Doc<"assignments">["submission"];
      fields.submission = submission === undefined ? previous?.submission : {
        // [] when never fetched, so a later empty fetch is not a change.
        ...submission, comments: submission.comments ?? previous?.submission?.comments ?? [],
      };
    }
    const doc = { ...fields, userId } as unknown as WithoutSystemFields<Doc<T>>;
    if (beforeWrite) await beforeWrite(existing, doc as UpsertRow<T>);
    if (sourceChanged(table, existing, doc as Record<string, unknown>)) {
      const source = doc as { courseCanvasId?: number; canvasId?: number };
      const courseId = table === "courses" ? source.canvasId : source.courseCanvasId;
      if (courseId !== undefined) changedCourses.add(courseId);
    }
    let changed = existing === null;
    if (!changed) {
      const existingRec = existing as Record<string, unknown>;
      for (const key in fields) {
        if (!sameValue(existingRec[key], fields[key])) {
          changed = true;
          break;
        }
      }
    }
    if (manifestEntries !== undefined) {
      const nextHash = computeManifestEntry(table, fields);
      if (manifestEntries.get(canvasId) !== nextHash) {
        manifestEntries.set(canvasId, nextHash);
        manifestDirty = true;
      }
    }
    if (changed) {
      changedCanvasIds.push(canvasId);
      postWrites.push(
        (async () => {
          let saved = existing;
          if (existing) {
            await ctx.db.patch(existing._id, { ...doc, syncedAt: now });
          } else {
            const id = await ctx.db.insert(table, { ...doc, syncedAt: now });
            if (isListSource(table) || table === "pages") {
              saved = (await ctx.db.get(id)) as Doc<T>;
            }
          }
          const sideTasks: Array<Promise<void>> = [];
          if (isListSource(table) && saved) {
            sideTasks.push(
              syncListSummary(ctx, table, { ...saved, ...doc } as unknown as Doc<ListSource>),
            );
          }
          if (table === "pages" && saved) {
            sideTasks.push(
              syncPageSummary(ctx, { ...saved, ...doc } as unknown as Doc<"pages">),
            );
          }
          sideTasks.push(updateSearchEntry(ctx, table, doc, courseActivity, folderPaths));
          await Promise.all(sideTasks);
        })(),
      );
    }
  }

  if (postWrites.length > 0) await Promise.all(postWrites);

  const deleted: number[] = [];
  if (manifestDeleteIds !== undefined && manifestDeleteIds.length > 0) {
    await Promise.all(
      manifestDeleteIds.map(async (canvasId) => {
        const row = existingMap!.get(canvasId);
        if (manifestEntries !== undefined) {
          manifestEntries.delete(canvasId);
          manifestDirty = true;
        }
        if (!row) return;
        deleted.push(canvasId);
        const tasks: Array<Promise<unknown>> = [
          removeListSummary(ctx, table, userId, canvasId),
          ctx.db.delete(row._id),
          removeSearchEntry(ctx, table, userId, canvasId),
        ];
        if (table === "pages") tasks.push(removePageSummary(ctx, userId, canvasId));
        await Promise.all(tasks);
      }),
    );
    if (deleted.length > 0 && options?.courseCanvasId !== undefined && sourceChanged(table, null, {})) {
      changedCourses.add(options.courseCanvasId);
    }
  } else if ((options?.prune || options?.pruneNonAnnouncements) && loadedCourseRows !== undefined) {
    const keep = new Set<number>();
    for (const r of rows) {
      const rec = r as Record<string, unknown>;
      if (options.pruneNonAnnouncements && rec.isAnnouncement === true) continue;
      keep.add(rec.canvasId as number);
    }
    const toDelete = loadedCourseRows.filter((r) => {
      const rec = r as Record<string, unknown>;
      if (options.pruneNonAnnouncements && rec.isAnnouncement === true) return false;
      return !keep.has(rec.canvasId as number);
    });
    if (toDelete.length > 0) {
      await Promise.all(
        toDelete.map(async (row) => {
          const canvasId = (row as unknown as SyncedDoc).canvasId;
          deleted.push(canvasId);
          if (manifestEntries !== undefined) {
            manifestEntries.delete(canvasId);
            manifestDirty = true;
          }
          const tasks: Array<Promise<unknown>> = [
            removeListSummary(ctx, table, userId, canvasId),
            ctx.db.delete(row._id),
            removeSearchEntry(ctx, table, userId, canvasId),
          ];
          if (table === "pages") tasks.push(removePageSummary(ctx, userId, canvasId));
          await Promise.all(tasks);
        }),
      );
      if (options.courseCanvasId !== undefined && sourceChanged(table, null, {})) {
        changedCourses.add(options.courseCanvasId);
      }
    }
  }

  const finalTasks: Array<Promise<unknown>> = [];
  if (manifestDirty && manifestEntries !== undefined && manifestCourseId !== undefined) {
    // A seeded manifest is saved even when no row changed, or every replay would
    // rescan the full rows. Only a course that is and was empty gets none.
    if (manifestDocs !== null || manifestEntries.size > 0 || deleted.length > 0) {
      finalTasks.push(
        saveSyncManifest(ctx, manifestDocs ?? [], userId, table, manifestCourseId, manifestEntries),
      );
    }
  }
  if (changedCourses.size > 0) {
    for (const courseId of changedCourses) {
      finalTasks.push(touchInterpretation(ctx, userId, courseId));
    }
  }
  if (finalTasks.length > 0) await Promise.all(finalTasks);

  return {
    deleted,
    changedCount: changedCanvasIds.length,
    changedCanvasIds,
  };
}

/**
 * Delete rows for a course that are no longer in `keepCanvasIds`. Only
 * call from a *full* sync, where the caller has fetched the complete set.
 */
export async function pruneCourseRows<T extends SyncedTableNames>(
  ctx: MutationCtx,
  table: T,
  userId: string,
  courseCanvasId: number,
  keepCanvasIds: ReadonlyArray<number>,
): Promise<number[]> {
  const keep = new Set(keepCanvasIds);
  const rows = (await ctx.db
    .query(table)
    .withIndex("by_user_course", (q) =>
      (q as unknown as UserCourseRange)
        .eq("userId", userId)
        .eq("courseCanvasId", courseCanvasId),
    )
    .collect()) as Doc<T>[];
  const deleted: number[] = [];
  for (const row of rows) {
    const canvasId = (row as unknown as SyncedDoc).canvasId;
    if (!keep.has(canvasId)) {
      deleted.push(canvasId);
      await removeListSummary(ctx, table, userId, canvasId);
      if (table === "pages") await removePageSummary(ctx, userId, canvasId);
      await ctx.db.delete(row._id);
      await removeSearchEntry(ctx, table, userId, canvasId);
    }
  }
  if (deleted.length > 0 && sourceChanged(table, null, {})) {
    await touchInterpretation(ctx, userId, courseCanvasId);
  }
  return deleted;
}

// Generic upsert/prune for synced tables. Every synced table has the
// `by_user_canvasId` index on ["userId", "canvasId"] and a `syncedAt`
// column; this keeps the per-table store mutations to a one-liner.

import type { TableNames } from "../_generated/dataModel";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { IndexRange, WithoutSystemFields } from "convex/server";
import { sourceChanged } from "./courseSource";
import { touchInterpretation } from "./interpretationRevision";
import { removeSearchEntry, updateSearchEntry } from "./searchEntries";
import schema from "../schema";
import { sameValue } from "./equality";
import { isListSource, syncListSummary, removeListSummary, type ListSource } from "./listSummaries";
import { parseSyllabusFacts } from "./syllabusFacts";

// Convex's index-builder types don't distribute over a union of table
// names, so the two shared indexes are typed structurally here. Every
// SyncedTable declares both indexes in schema.ts with exactly these fields.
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
  /** When set, loads all rows for this course in a single scan and prunes omitted ids if `prune` is true. */
  courseCanvasId?: number;
  /** Delete rows in `courseCanvasId` (or all user rows for `courses`) not present in `rows`. */
  prune?: boolean;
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
): Promise<number[]> {
  const now = Date.now();
  const courseActivity = new Map<string, boolean>();
  const changedCourses = new Set<number>();
  const schemaKeys = Object.keys(schema.tables[table].validator.fields).filter(
    (key) =>
      key !== "syncedAt" &&
      key !== "userId" &&
      !(table === "courses" && (key === "verifiedInstructors" || key === "syllabusFacts")),
  );

  // Batch-load existing rows once instead of N sequential index lookups.
  let existingMap = options?.existingByCanvasId;
  let loadedCourseRows: Doc<T>[] | undefined;
  if (existingMap === undefined) {
    if (options?.courseCanvasId !== undefined && (options.prune || rows.length >= 4)) {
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
  }

  const reactivatedCourses = new Set<number>();
  const postWrites: Array<Promise<void>> = [];

  for (const row of rows) {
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
      if (previous?.enrollmentState === "completed" && fields.enrollmentState !== "completed") {
        reactivatedCourses.add(canvasId);
      }
    }
    if (table === "pages" && incoming.body === undefined) {
      const previous = existing as Doc<"pages"> | null;
      // Page metadata responses may omit the body. Explicit unavailable or
      // locked responses must still remove previously accessible content.
      fields.body = incoming.contentUnavailable === true || incoming.lockedForUser === true
        ? "" : previous?.body;
      fields.contentUnavailable = incoming.contentUnavailable ?? previous?.contentUnavailable;
    }
    if (table === "assignments") {
      const previous = existing as Doc<"assignments"> | null;
      const submission = incoming.submission as Doc<"assignments">["submission"];
      // No submission object means the endpoint did not include one. Clearing
      // a grade is represented by a submission without postedAt/score/grade.
      fields.submission = submission === undefined ? previous?.submission : {
        ...submission, comments: submission.comments ?? previous?.submission?.comments,
      };
    }
    const doc = { ...fields, userId } as unknown as WithoutSystemFields<Doc<T>>;
    if (beforeWrite) await beforeWrite(existing, doc as UpsertRow<T>);
    if (sourceChanged(table, existing, { ...existing, ...doc })) {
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
    if (changed) {
      postWrites.push(
        (async () => {
          let saved = existing;
          if (existing) {
            await ctx.db.patch(existing._id, { ...doc, syncedAt: now });
          } else {
            const id = await ctx.db.insert(table, { ...doc, syncedAt: now });
            if (isListSource(table)) saved = (await ctx.db.get(id)) as Doc<T>;
          }
          const sideTasks: Array<Promise<void>> = [];
          if (isListSource(table) && saved) {
            sideTasks.push(
              syncListSummary(ctx, table, { ...saved, ...doc } as unknown as Doc<ListSource>),
            );
          }
          sideTasks.push(updateSearchEntry(ctx, table, doc, courseActivity));
          await Promise.all(sideTasks);
        })(),
      );
    }
  }

  if (postWrites.length > 0) await Promise.all(postWrites);

  const deleted: number[] = [];
  if (options?.prune && options.courseCanvasId !== undefined && loadedCourseRows !== undefined) {
    const keep = new Set(rows.map((r) => (r as unknown as SyncedDoc).canvasId));
    const toDelete = loadedCourseRows.filter(
      (r) => !keep.has((r as unknown as SyncedDoc).canvasId),
    );
    if (toDelete.length > 0) {
      await Promise.all(
        toDelete.map(async (row) => {
          const canvasId = (row as unknown as SyncedDoc).canvasId;
          deleted.push(canvasId);
          await Promise.all([
            removeListSummary(ctx, table, userId, canvasId),
            ctx.db.delete(row._id),
            removeSearchEntry(ctx, table, userId, canvasId),
          ]);
        }),
      );
      if (sourceChanged(table, null, {})) changedCourses.add(options.courseCanvasId);
    }
  }

  if (changedCourses.size > 0) {
    await Promise.all(
      [...changedCourses].map((courseId) => touchInterpretation(ctx, userId, courseId)),
    );
  }
  void reactivatedCourses;
  return deleted;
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
  const toDelete = rows.filter((row) => !keep.has((row as unknown as SyncedDoc).canvasId));
  if (toDelete.length === 0) return [];
  const deleted = toDelete.map((row) => (row as unknown as SyncedDoc).canvasId);
  await Promise.all(
    toDelete.map(async (row) => {
      const canvasId = (row as unknown as SyncedDoc).canvasId;
      await Promise.all([
        removeListSummary(ctx, table, userId, canvasId),
        ctx.db.delete(row._id),
        removeSearchEntry(ctx, table, userId, canvasId),
      ]);
    }),
  );
  if (sourceChanged(table, null, {})) await touchInterpretation(ctx, userId, courseCanvasId);
  return deleted;
}

import { omit } from "convex-helpers";
import type { Doc, TableNames } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { sameValue } from "./equality";

export const summaryTables = {
  courses: "courseSummaries", assignments: "assignmentSummaries",
  quizzes: "quizSummaries", discussions: "discussionSummaries",
} as const;
export type ListSource = keyof typeof summaryTables;

export function isListSource(table: TableNames): table is ListSource {
  return table in summaryTables;
}

/**
 * Single-pass HTML-to-excerpt scanner that stops immediately at 320 emitted
 * characters instead of running 4 global regexes across the entire HTML body.
 */
export function announcementExcerpt(html: string | undefined): string | undefined {
  if (!html) return undefined;
  const len = html.length;
  let out = "";
  let prevSpace = true;
  let i = 0;

  while (i < len && out.length < 320) {
    const c = html.charCodeAt(i);
    if (c === 60) {
      // '<' — skip tag and treat as whitespace separator
      const close = html.indexOf(">", i + 1);
      if (close === -1) {
        // Unclosed '<' — preserve rest as text
        if (!prevSpace && out.length < 320) {
          out += html[i];
          prevSpace = false;
        } else if (out.length < 320) {
          out += html[i];
          prevSpace = false;
        }
        i += 1;
        continue;
      }
      if (!prevSpace && out.length > 0) prevSpace = true;
      i = close + 1;
      continue;
    }
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 160) {
      if (out.length > 0) prevSpace = true;
      i += 1;
      continue;
    }
    if (c === 38) {
      // '&' — handle &nbsp; and &amp; cleanly
      if (
        i + 5 < len &&
        html.charCodeAt(i + 1) === 110 &&
        html.charCodeAt(i + 2) === 98 &&
        html.charCodeAt(i + 3) === 115 &&
        html.charCodeAt(i + 4) === 112 &&
        html.charCodeAt(i + 5) === 59
      ) {
        if (out.length > 0) prevSpace = true;
        i += 6;
        continue;
      }
      if (
        i + 4 < len &&
        html.charCodeAt(i + 1) === 97 &&
        html.charCodeAt(i + 2) === 109 &&
        html.charCodeAt(i + 3) === 112 &&
        html.charCodeAt(i + 4) === 59
      ) {
        if (prevSpace && out.length > 0) {
          if (out.length + 1 >= 320) break;
          out += " ";
        }
        out += "&";
        prevSpace = false;
        i += 5;
        continue;
      }
    }
    // Scan contiguous plain text run up to next '<', '&', or whitespace
    const start = i;
    i += 1;
    while (i < len) {
      const ch = html.charCodeAt(i);
      if (ch === 60 || ch === 38 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 160) break;
      i += 1;
    }
    if (prevSpace && out.length > 0) {
      if (out.length >= 320) break;
      out += " ";
    }
    const rem = 320 - out.length;
    const runLen = i - start;
    out += runLen <= rem ? html.slice(start, i) : html.slice(start, start + rem);
    prevSpace = false;
  }

  return out.length > 0 ? out : undefined;
}

export function summarizeSource(table: ListSource, source: Doc<ListSource>) {
  switch (table) {
    case "courses": {
      const row = source as Doc<"courses">;
      return { ...omit(row, ["_id", "_creationTime", "syllabusBody", "syncedAt"]),
        sourceId: row._id, sourceCreatedAt: row._creationTime };
    }
    case "assignments": {
      const row = source as Doc<"assignments">;
      return { ...omit(row, ["_id", "_creationTime", "description", "submission", "syncedAt", "canvasUpdatedAt", "allowedExtensions"]),
        submission: row.submission ? omit(row.submission, ["comments"]) : undefined,
        sourceId: row._id, sourceCreatedAt: row._creationTime };
    }
    case "quizzes": {
      const row = source as Doc<"quizzes">;
      return { ...omit(row, ["_id", "_creationTime", "description", "syncedAt"]),
        sourceId: row._id, sourceCreatedAt: row._creationTime };
    }
    case "discussions": {
      const row = source as Doc<"discussions">;
      return { ...omit(row, ["_id", "_creationTime", "message", "syncedAt"]),
        excerpt: announcementExcerpt(row.message), sourceId: row._id, sourceCreatedAt: row._creationTime };
    }
  }
}

/** Called in the same transaction as every source write, including backfill. */
export async function syncListSummary(ctx: MutationCtx, table: ListSource, source: Doc<ListSource>) {
  const target = summaryTables[table];
  const next = summarizeSource(table, source);
  const existing = await ctx.db.query(target).withIndex("by_user_canvasId", (q) =>
    q.eq("userId", source.userId).eq("canvasId", source.canvasId)).unique();
  if (!existing) await ctx.db.insert(target, next);
  else if (!sameValue(omit(existing, ["_id", "_creationTime"]), next))
    await ctx.db.replace(existing._id, next);
}

export async function removeListSummary(ctx: MutationCtx, table: TableNames, userId: string, canvasId: number) {
  if (!isListSource(table)) return;
  const existing = await ctx.db.query(summaryTables[table]).withIndex("by_user_canvasId", (q) =>
    q.eq("userId", userId).eq("canvasId", canvasId)).unique();
  if (existing) await ctx.db.delete(existing._id);
}

/** Only the deliberate reader switch is a list dependency, never sync status
 * or migration progress. A rollback leaves the compatible writers running. */
export async function compactListsEnabled(ctx: QueryCtx | MutationCtx) {
  const state = await ctx.db.query("listRollout").withIndex("by_key", (q) =>
    q.eq("key", "compact-v1")).unique();
  return state?.enabled === true;
}

export function sourceOrder(row: { _creationTime: number; sourceCreatedAt?: number }) {
  return row.sourceCreatedAt ?? row._creationTime;
}

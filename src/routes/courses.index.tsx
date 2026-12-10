import { useMemo, type ReactNode } from "react";
import { useInboxFeed, useTodoList } from "@/lib/list-queries";
import { createFileRoute, Link } from "@tanstack/react-router";
import { BookOpen } from "lucide-react";
import { api } from "../../convex/_generated/api";
import { useQuery } from "@/lib/convex-query";
import { useSeen } from "@/lib/seen";
import { PageHeader } from "@/components/app/page-header";
import { LEDGER_COLS, LedgerRow, NewCountsHead } from "@/components/course/ledger-row";
import { LedgerPastTerms } from "@/components/course/ledger-past";
import { LedgerFold } from "@/components/course/ledger-fold";
import { formatSince } from "@/lib/dates";
import { useCourses, useNow, type Course } from "@/lib/hooks";
import { useSyncInfo } from "@/lib/sync-info";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/courses/")({
  component: CoursesIndex,
});

function CoursesIndex() {
  const { loading, courses, visible, other, past, termName, color } = useCourses();
  const todos = useTodoList();
  const feed = useInboxFeed();
  const info = useSyncInfo();
  const now = useNow();
  const seenFiles = useSeen("file");

  const activeCourseIds = useMemo(
    () => [...visible, ...other].map((c) => c.canvasId),
    [visible, other],
  );
  const freshBatched = useQuery(
    api.files.freshByCourses,
    activeCourseIds.length > 0 ? { courseCanvasIds: activeCourseIds } : "skip",
  );
  const freshByCourse = useMemo(
    () => new Map((freshBatched ?? []).map((entry) => [entry.courseCanvasId, entry.files])),
    [freshBatched],
  );

  const rows = (list: Course[]) =>
    list.map((course) => (
      <LedgerRow
        key={course.canvasId}
        course={course}
        color={color(course.canvasId)}
        todos={todos}
        feed={feed}
        fresh={freshByCourse.get(course.canvasId)}
        seenFiles={seenFiles}
        now={now}
      />
    ));

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <PageHeader
        contentClassName="max-w-[1080px]"
        title="Courses"
        subtitle={subtitle(termName, visible, info?.lastSyncedAt, now)}
      />

      {/* Capped and left on the gutter, so values sit near their names on wide screens. */}
      <div className="w-full md:max-w-[1128px]">
        {loading ? (
          <LedgerSkeleton />
        ) : courses.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-20 text-center">
            <BookOpen className="size-5 text-ink-3" aria-hidden />
            <p className="text-[13px] text-ink-2">No courses yet.</p>
            <p className="text-[12.5px] text-ink-3">
              Connect Canvas in{" "}
              <Link to="/settings" className="font-medium text-ink underline underline-offset-4">
                Settings
              </Link>
              , then run a sync.
            </p>
          </div>
        ) : (
          <>
            {visible.length > 0 && (
              <div
                className={cn(
                  "mx-6 hidden items-end border-b border-line pt-[10px] pb-2 text-[12px] font-medium text-ink-3 md:grid",
                  LEDGER_COLS,
                )}
              >
                <span>Course</span>
                <span>Next due</span>
                <NewCountsHead />
              </div>
            )}
            {rows(visible)}
            {visible.length === 0 && (
              <p className="px-4 py-6 text-[13px] text-ink-3 md:px-6">
                {other.length > 0
                  ? "No courses in the current term."
                  : "Every course this term is hidden. Unhide one in Settings."}
              </p>
            )}
            {other.length > 0 && (
              <LedgerFold
                label="Other"
                count={other.length}
                hint="Orientation, advising and student-org courses"
              >
                {rows(other)}
              </LedgerFold>
            )}
            <LedgerPastTerms courses={past} color={color} />
          </>
        )}
      </div>
    </div>
  );
}

/** "Fall 2026 · 4 courses · synced 2 minutes ago" — the parts we know. */
function subtitle(
  termName: string | undefined,
  visible: Course[],
  lastSyncedAt: number | undefined,
  now: number,
): ReactNode {
  const parts = [termName, visible.length > 0 ? `${visible.length} course${visible.length === 1 ? "" : "s"}` : undefined].filter(
    (part): part is string => part !== undefined,
  );
  const synced = lastSyncedAt === undefined ? undefined : `synced ${formatSince(lastSyncedAt, now)}`;
  if (parts.length === 0 && synced === undefined) return undefined;
  // Phones keep the term and count; the sync time would only truncate there.
  return (
    <>
      {parts.join(" · ")}
      {synced !== undefined && (
        <span className="max-md:hidden">
          {parts.length > 0 ? " · " : ""}
          {synced}
        </span>
      )}
    </>
  );
}

function LedgerSkeleton() {
  return (
    <div>
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="flex h-[62px] items-center gap-3 border-b border-line px-4 md:px-6">
          <div className="flex-1 space-y-2">
            <div className="h-3 w-1/3 rounded bg-chip" />
            <div className="h-2.5 w-1/4 rounded bg-chip" />
          </div>
        </div>
      ))}
    </div>
  );
}

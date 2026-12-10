import { createFileRoute, Link, Navigate } from "@tanstack/react-router";
import { useQuery } from "@/lib/convex-query";
import { ArrowUpRight, ChevronLeft, SearchX } from "lucide-react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { HEADER_BAR } from "@/components/app/page-header";
import { TodoDetail } from "@/components/todo/todo-detail";
import { announcementsHref } from "@/lib/course-routes";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/todo/$key")({
  component: TodoPage,
});

function parseKey(key: string) {
  const i = key.indexOf(":");
  const kind = key.slice(0, i);
  const rest = key.slice(i + 1);
  if (kind === "local") return { kind: "local", todoId: rest as Id<"todos"> } as const;
  if (kind === "assignment" || kind === "quiz" || kind === "discussion") {
    return { kind, canvasId: Number(rest) } as const;
  }
  return null;
}

function TodoPage() {
  const { key } = Route.useParams();
  const ref = parseKey(key);
  const item = useQuery(api.todos.get, ref ? { ref } : "skip");

  // Pre-subscribe description and submission panel in parallel with todos.get
  // so TodoDetail renders without a 2-roundtrip waterfall.
  useQuery(
    api.todos.description,
    ref && ref.kind !== "local" ? { kind: ref.kind, canvasId: ref.canvasId } : "skip",
  );
  useQuery(
    api.submissions.panel,
    ref?.kind === "assignment" ? { assignmentCanvasId: ref.canvasId } : "skip",
  );

  // Canvas writes announcements as `discussion_topics/:id`, so a rewritten
  // link can land here for something that was never a todo.
  const orphan = ref?.kind === "discussion" && item === null;
  const discussion = useQuery(
    api.discussions.get,
    orphan ? { canvasId: ref.canvasId } : "skip",
  );

  if (discussion !== undefined && discussion !== null && discussion.isAnnouncement) {
    return (
      <Navigate
        to={announcementsHref(discussion.courseCanvasId, discussion.canvasId)}
        replace
      />
    );
  }

  const looking = orphan && discussion === undefined;
  const missing = (ref === null || item === null) && !looking;

  return (
    <div className="flex flex-1 flex-col">
      {/* The page frame: a 64px bar with the breadcrumb centred in it, in
          the body's left-aligned 720px column (the page's title is the
          heading below). Phones get a compact 48px back bar, with Open in
          Canvas as its labelled outline action so the page's own Plan leads the body. */}
      <header className={cn(HEADER_BAR, "max-md:h-12")}>
        <div className="flex h-full w-full max-w-[720px] items-center">
          <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center">
            <div className="flex h-6 min-w-0 items-center gap-2">
              <Link
                to="/"
                className="-ml-2 flex h-7 shrink-0 items-center gap-1 rounded-md pr-[10px] pl-[6px] text-[13px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none"
              >
                <ChevronLeft className="size-4" />
                Home
              </Link>
            </div>
          </nav>
          {item && item.kind !== "local" && item.htmlUrl && (
            <a
              href={item.htmlUrl}
              target="_blank"
              rel="noreferrer"
              aria-label="Open in Canvas"
              className="inline-flex h-8 shrink-0 items-center gap-[6px] rounded-lg border border-line px-3 text-[13px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none md:hidden"
            >
              Canvas
              <ArrowUpRight className="size-[14px] text-ink-3" aria-hidden />
            </a>
          )}
        </div>
      </header>
      {/* A flex column, so the detail's xl rail runs the full height. */}
      <div className="flex flex-1 flex-col">
        {missing ? (
          <div className="flex flex-col items-center gap-2 px-5 py-16 text-center">
            <SearchX className="size-5 text-ink-3" />
            <div className="text-[14px] font-medium text-ink-2">Todo not found</div>
            <div className="text-[12.5px] text-ink-3">It may have been deleted, or Canvas removed it.</div>
          </div>
        ) : item === undefined || item === null ? null : (
          <TodoDetail item={item} />
        )}
      </div>
    </div>
  );
}

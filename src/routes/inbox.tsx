import { useInboxFeed, useTodoList } from "@/lib/list-queries";
import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useMediaQuery } from "@/lib/clock";
import { useMutation } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { FeedItem } from "../../convex/inbox";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CheckCheck, Inbox } from "lucide-react";
import { PageHeader } from "@/components/app/page-header";
import { SectionCount } from "@/components/app/bits";
import { CourseSelect, InboxFilters, UnreadToggle, type TypeCounts } from "@/components/inbox/filters";
import { InboxRow } from "@/components/inbox/row";
import { DetailEmpty, DetailLoading, InboxDetail } from "@/components/inbox/detail";
import { parseInboxSearch, type InboxSearch } from "@/components/inbox/search";
import { feedSeenKind, groupFeed } from "@/lib/feed";
import { formatSince } from "@/lib/dates";
import { useNow, useToday } from "@/lib/hooks";
import { useListWindow } from "@/lib/list-window";
import { useSyncInfo } from "@/lib/sync-info";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/inbox")({
  validateSearch: parseInboxSearch,
  component: InboxPage,
});

function InboxPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const feed = useInboxFeed();
  const todos = useTodoList();
  const info = useSyncInfo();
  const today = useToday();
  const now = useNow();
  const markAll = useMutation(api.inbox.markAllSeen);
  const markSeen = useMutation(api.seenState.markSeen);
  const markUnseen = useMutation(api.seenState.markUnseen);

  const all = useMemo(() => feed ?? [], [feed]);
  const unreadTotal = all.filter((f) => !f.seen).length;

  // Everything the course scope and unread toggle allow.
  const scoped = useMemo(
    () =>
      all.filter(
        (f) =>
          (search.course === undefined || f.courseCanvasId === search.course) &&
          (search.unread !== true || !f.seen),
      ),
    [all, search.course, search.unread],
  );
  // Tabs count unread, the same number the header and sidebar show, so every
  // count on screen means one thing.
  const counts = useMemo<TypeCounts>(() => {
    const unread = scoped.filter((f) => !f.seen);
    const of = (type: FeedItem["type"]) => unread.filter((f) => f.type === type).length;
    return {
      announcement: of("announcement"),
      grade: of("grade"),
      change: of("change"),
      assignment: of("assignment"),
    };
  }, [scoped]);
  const items = useMemo(
    () => (search.type === undefined ? scoped : scoped.filter((f) => f.type === search.type)),
    [scoped, search.type],
  );
  const grouped = useMemo(() => groupFeed(items, today, now), [items, today, now]);

  // Due dates for new-assignment rows: the feed carries points but no date.
  const dueByAssignment = useMemo(() => {
    const map = new Map<number, number>();
    for (const t of todos ?? []) {
      if (t.kind === "assignment" && t.canvasId !== undefined && t.dueAt !== undefined) {
        map.set(t.canvasId, t.dueAt);
      }
    }
    return map;
  }, [todos]);

  // Looked up across the whole feed, not the filtered list: reading an item
  // with "Unread only" on drops it from the list but must not close it.
  const selected = search.item === undefined ? undefined : all.find((f) => f.key === search.item);
  // With nothing picked, the wide layout previews the top of the list instead
  // of an empty pane. A preview is not a read: only `selected` marks seen.
  const wide = useWide();
  const preview = selected === undefined && search.item === undefined && wide ? items[0] : undefined;
  const shown = selected ?? preview;

  // Only the first rows render; more arrive as the reader scrolls. The open
  // item is always among them, however far down a link lands, and a change of
  // filters starts from the top rows again.
  const shownKey = shown?.key;
  const shownAt = useMemo(
    () => (shownKey === undefined ? -1 : items.findIndex((f) => f.key === shownKey)),
    [items, shownKey],
  );
  const { limit, sentinel } = useListWindow(items.length, {
    resetKey: `${search.type}|${search.course}|${search.unread}`,
    mustShow: shownAt + 1,
  });
  // Groups keep the feed's order, so the first `limit` rows are a prefix of
  // them. Headers count the whole group, rendered or not.
  const visible = useMemo(() => {
    const out: { label: string; count: number; rows: FeedItem[] }[] = [];
    let budget = limit;
    for (const group of grouped) {
      if (budget <= 0) break;
      const rows = budget >= group.items.length ? group.items : group.items.slice(0, budget);
      budget -= rows.length;
      out.push({ label: group.label, count: group.items.length, rows });
    }
    return out;
  }, [grouped, limit]);

  const setSearch = useCallback(
    (patch: Partial<InboxSearch>) => {
      void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
    },
    [navigate],
  );

  // Opening an item is reading it, however it got opened. Keyed on the
  // selected key so "Mark unread" is not undone on the next render.
  const selectedKey = selected?.key;
  useEffect(() => {
    if (selected === undefined || selected.seen) return;
    void markSeen({
      kind: feedSeenKind(selected.type),
      canvasId: selected.canvasId,
      seenVersion: selected.seenVersion,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey]);

  const onMarkUnread = useCallback(() => {
    if (shown === undefined) return;
    void markUnseen({
      kind: feedSeenKind(shown.type),
      canvasId: shown.canvasId,
    });
  }, [shown, markUnseen]);

  const checked =
    info?.syncing === true
      ? "syncing now"
      : info?.lastSyncedAt !== undefined
        ? `checked ${formatSince(info.lastSyncedAt, now)}`
        : undefined;

  const subtitle = [
    unreadTotal > 0 ? `${unreadTotal} unread` : feed === undefined ? undefined : "All caught up",
    checked,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:h-full">
      <div className={cn("shrink-0", search.item !== undefined && "hidden lg:block")}>
        <PageHeader
          title="Inbox"
          subtitle={subtitle}
          actions={
            <>
              <div className="hidden items-center gap-4 lg:flex">
                <CourseSelect search={search} onChange={setSearch} />
                <UnreadToggle search={search} onChange={setSearch} />
              </div>
              {unreadTotal > 0 && (
                <button
                  type="button"
                  onClick={() => void markAll()}
                  aria-label="Mark all read"
                  title="Mark all read"
                  className="inline-flex h-8 cursor-pointer items-center gap-[6px] rounded-md px-2 text-[12.5px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none max-sm:size-9 max-sm:justify-center max-sm:rounded-full max-sm:border max-sm:border-line max-sm:px-0 lg:ml-1"
                >
                  <CheckCheck className="size-[15px]" aria-hidden />
                  <span className="hidden sm:inline">Mark all read</span>
                </button>
              )}
            </>
          }
        />
      </div>

      <div className="flex min-h-0 flex-1">
        <section
          aria-label="Inbox items"
          className={cn(
            "flex min-w-0 flex-1 flex-col border-line lg:w-[420px] lg:flex-none lg:overflow-y-auto lg:border-r xl:w-[512px] 2xl:w-[560px]",
            search.item !== undefined && "hidden lg:flex",
          )}
        >
          <div className="sticky top-0 z-10 bg-surface">
            <InboxFilters search={search} counts={counts} onChange={setSearch} />
          </div>

          <div className="pb-8">
            {feed === undefined ? (
              <ListSkeleton />
            ) : all.length === 0 ? (
              <Empty
                title="That's everything"
                body="Announcements, posted grades and new assignments show up here."
              />
            ) : items.length === 0 ? (
              <Empty title="No matches" body="Nothing in the feed fits these filters.">
                <button
                  type="button"
                  onClick={() => setSearch({ type: undefined, course: undefined, unread: undefined })}
                  className="mt-1 inline-flex h-7 cursor-pointer items-center rounded-md px-[10px] text-[12.5px] font-medium text-ink-2 shadow-[inset_0_0_0_1px_var(--line-2)] transition-colors hover:bg-hover hover:text-ink"
                >
                  Clear filters
                </button>
              </Empty>
            ) : (
              visible.map((group) => (
                <section key={group.label} aria-label={group.label}>
                  <h2 className="flex items-baseline gap-2 pt-5 pr-4 pb-[6px] pl-6 text-[13px] font-semibold tracking-[-0.01em] text-ink md:pr-6 md:pl-8">
                    {group.label}
                    <SectionCount n={group.count} />
                  </h2>
                  {group.rows.map((f) => (
                    <InboxRow
                      key={f.key}
                      item={f}
                      now={now}
                      dueAt={dueByAssignment.get(f.canvasId)}
                      selected={f.key === shown?.key}
                    />
                  ))}
                </section>
              ))
            )}
            {items.length > 0 && sentinel}
          </div>
        </section>

        <section
          aria-label="Reading pane"
          className={cn(
            "min-w-0 flex-1 lg:overflow-y-auto",
            search.item === undefined && "hidden lg:block",
          )}
        >
          {shown !== undefined ? (
            <InboxDetail
              key={shown.key}
              item={shown}
              dueAt={dueByAssignment.get(shown.canvasId)}
              onMarkUnread={onMarkUnread}
            />
          ) : search.item === undefined ? (
            feed === undefined ? null : <DetailEmpty />
          ) : feed === undefined ? (
            <DetailLoading />
          ) : (
            <Empty
              title="Not in the feed"
              body="This item has aged out of the Inbox."
              className="h-full justify-center"
            >
              <Link
                to="/inbox"
                search={(prev) => ({ ...prev, item: undefined })}
                className="mt-1 inline-flex h-7 items-center rounded-md px-[10px] text-[12.5px] font-medium text-ink-2 no-underline shadow-[inset_0_0_0_1px_var(--line-2)] transition-colors hover:bg-hover hover:text-ink"
              >
                Back to Inbox
              </Link>
            </Empty>
          )}
        </section>
      </div>
    </div>
  );
}

const WIDE = "(min-width: 1024px)";

/** True at Tailwind's `lg`, where the list and reading pane sit side by side. */
function useWide(): boolean {
  return useMediaQuery(WIDE);
}

function Empty({
  title,
  body,
  className,
  children,
}: {
  title: string;
  body: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col items-center gap-2 px-10 py-14 text-center", className)}>
      <span className="mb-1 grid size-10 place-items-center rounded-xl border border-line bg-sunken text-ink-3">
        <Inbox className="size-[18px]" strokeWidth={1.75} aria-hidden />
      </span>
      <span className="text-[14px] font-medium text-ink">{title}</span>
      <span className="max-w-[280px] text-[12.5px] leading-[1.55] text-ink-3">{body}</span>
      {children}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="pt-5">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="flex items-start gap-3 py-[13px] pr-4 pl-6 md:pr-6 md:pl-8">
          <div className="mt-[2px] size-[15px] rounded bg-chip" />
          <div className="flex-1 space-y-2">
            <div className="h-3 w-2/3 rounded bg-chip" />
            <div className="h-2.5 w-1/3 rounded bg-chip" />
          </div>
        </div>
      ))}
    </div>
  );
}

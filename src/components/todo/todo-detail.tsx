import { useDraft, useSourcedDraft } from "@/lib/drafts";
import { useEffect, useMemo, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { useQuery } from "@/lib/convex-query";
import {
  AlertCircle,
  ArrowUpRight,
  CalendarDays,
  Check,
  Circle,
  Clock,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { TodoItem } from "../../../convex/todos";
import { CourseTag } from "@/components/app/bits";
import { Button } from "@/components/ui/button";
import { SubmissionPanel } from "@/components/todo/submission-panel";
import { IMAGE_FRAME } from "@/lib/prose";
import { useRemoveSubtask, useSetDone, useSetPlannedDay, useSetSubtaskDone } from "@/lib/optimistic-todos";
import { refOf } from "@/lib/todo-ref";
import {
  addDays,
  dayKeyOf,
  formatDayLong,
  formatDayShort,
  formatLate,
  formatPlannedRelative,
  formatTime,
} from "@/lib/dates";
import { isOverdue } from "@/lib/agenda";
import { courseStyle, useCourses, useNow, useToday } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const KIND_LABEL = { assignment: "Assignment", quiz: "Quiz", discussion: "Discussion", local: "Personal task" } as const;

export function TodoDetail({ item }: { item: TodoItem }) {
  const { label, color, byId } = useCourses();
  const today = useToday();
  const now = useNow();
  const navigate = useNavigate();
  const ref = refOf(item);

  const setDone = useSetDone();
  const setPlannedDay = useSetPlannedDay();
  const setNotes = useMutation(api.todos.setNotes);
  const addSubtask = useMutation(api.todos.addSubtask);
  const setSubtaskDone = useSetSubtaskDone();
  const removeSubtask = useRemoveSubtask();
  const updateLocal = useMutation(api.todos.updateLocal);
  const deleteLocal = useMutation(api.todos.deleteLocal);

  const description = useQuery(
    api.todos.description,
    item.kind === "local" ? "skip" : { kind: item.kind, canvasId: item.canvasId! },
  );
  const sanitizedDescription = useMemo(
    () => (description ? sanitize(description) : ""),
    [description],
  );

  const done = item.doneAt !== undefined;
  const overdue = isOverdue(item, now);
  const course = item.courseCanvasId === undefined ? undefined : byId.get(item.courseCanvasId);
  const isLocal = item.kind === "local";

  // Keyboard: P focuses the plan field, D toggles done.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "p") {
        e.preventDefault();
        const phone = !window.matchMedia("(min-width: 768px)").matches;
        document.getElementById(phone ? "plan-date-phone" : "plan-date")?.focus();
      }
      if (e.key.toLowerCase() === "d") {
        e.preventDefault();
        void setDone({ ref, done: !done });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ref, done, setDone]);

  return (
    // Below xl one stacked column, the top bar's left-aligned 720px. At xl Plan
    // and Notes move to a full-height 340px right rail, like Home's and the
    // course page's, and the main column runs to 24px before it (the prose
    // keeps its own reading measure). The main wrapper is `contents` below xl
    // so the rail can sit between its sections.
    <div
      className="flex w-full max-w-[768px] flex-1 flex-col px-4 pb-10 md:px-6 xl:max-w-none xl:flex-row xl:px-0 xl:pb-0"
      style={courseStyle(color(item.courseCanvasId))}
    >
      <div className="contents xl:block xl:min-w-0 xl:flex-1 xl:px-6 xl:pb-10">
      {/* Header */}
      <div className="pt-4 pb-4 md:pt-8 md:pb-6">
        <div className="flex flex-wrap items-center gap-x-[7px] gap-y-1 text-[12.5px] text-ink-3">
          {course ? (
            <>
              <CourseTag>{label(course.canvasId)}</CourseTag>
              <span className="text-line-2" aria-hidden>·</span>
            </>
          ) : null}
          <span>{KIND_LABEL[item.kind]}</span>
          {item.pointsPossible !== undefined && (
            <>
              <span className="text-line-2" aria-hidden>·</span>
              <span className="tabular">{item.pointsPossible} {item.pointsPossible === 1 ? "point" : "points"}</span>
            </>
          )}
        </div>
        {/* The same completion circle as the agenda row, beside the title. */}
        <div className="mt-2 flex items-start gap-3">
          <button
            type="button"
            aria-label={done ? "Mark not done" : "Mark done"}
            aria-pressed={done}
            onClick={() => void setDone({ ref, done: !done })}
            className={cn(
              "mt-[3px] grid size-[22px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none",
              done ? "border-ink-3 bg-ink-3" : "border-ink-3/70 hover:border-ink-2 hover:bg-chip",
            )}
          >
            <Check className={cn("size-[13px] stroke-[2.4] text-today-fg", !done && "opacity-0")} />
          </button>
          <div className="min-w-0 flex-1">
            {isLocal ? (
              <EditableTitle title={item.title} onSave={(title) => updateLocal({ todoId: item.todoId!, title })} />
            ) : (
              <h1 className={cn("text-[22px] leading-[1.25] font-semibold tracking-[-0.022em] text-pretty", done ? "text-ink-3" : "text-ink")}>
                {item.title}
              </h1>
            )}
          </div>
        </div>
        {/* Status chips wrap among themselves; Open in Canvas ends the row at
            the content's right edge (on a phone it's the top bar's action). */}
        <div className="mt-[14px] flex items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-[6px]">
            {done ? (
              <StatusChip>
                <Check />
                Done {formatDayShort(dayKeyOf(item.doneAt!))}, {formatTime(item.doneAt!)}
                {item.doneBySubmission ? " · on submission" : ""}
              </StatusChip>
            ) : overdue && item.dueAt !== undefined ? (
              // One alarm: Canvas's "missing" flag and the lateness read as a single pill.
              <StatusChip alarm>
                <Clock />
                {item.submission === "missing" ? "Missing" : "Overdue"} · {formatLate(item.dueAt, now)}
              </StatusChip>
            ) : null}
            {/* The due date is a fact, not a status: plain muted text. */}
            <span className="text-[12.5px] whitespace-nowrap text-ink-3 tabular">
              {item.dueAt !== undefined
                ? `Due ${formatDayShort(dayKeyOf(item.dueAt))}, ${formatTime(item.dueAt)}`
                : "No due date"}
            </span>
            {item.plannedDay !== undefined && (
              <StatusChip>
                <CalendarDays />
                Planned {formatPlannedRelative(item.plannedDay, today)}
              </StatusChip>
            )}
            {isLocal && !course && <StatusChip>No course</StatusChip>}
            <SubmissionChip item={item} merged={overdue && !done} />
          </div>
          {!isLocal && item.htmlUrl && (
            <Button
              asChild
              size="sm"
              className="-mt-1 h-8 shrink-0 rounded-lg border border-line bg-surface px-3 text-[12.5px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover hover:text-ink max-md:hidden"
            >
              <a href={item.htmlUrl} target="_blank" rel="noreferrer">
                Open in Canvas
                <ArrowUpRight className="size-[14px]" />
              </a>
            </Button>
          )}
        </div>
        {/* Phones: the plan controls right under the status line, above the
            description, so planning is the first thing in reach. */}
        <PlanControls
          className="mt-3 md:hidden"
          grid="always"
          dateId="plan-date-phone"
          value={item.plannedDay}
          today={today}
          onPlan={(plannedDay) => void setPlannedDay({ ref, plannedDay })}
        />
      </div>

      {/* Description (Canvas): above Plan and Notes on a phone, where they stack tall. */}
      {!isLocal && sanitizedDescription && (
        <PropertyRow title="Description" prose className="order-2 max-md:order-1">
          <div className={PROSE} dangerouslySetInnerHTML={{ __html: sanitizedDescription }} />
        </PropertyRow>
      )}

      {/* Submission (Canvas) */}
      {!isLocal && (
        <PropertyRow title="Submission" prose className="order-3">
          <div className="flex items-start gap-[10px]">
            <SubmissionIcon item={item} />
            <div className="min-w-0">
              <div className={cn("text-[13.5px] font-medium text-ink", (item.submission === "missing" || item.submission === "late") && "text-red")}>
                {submissionTitle(item)}
              </div>
              <div className="mt-[2px] text-[12.5px] text-ink-3">
                {item.submittedAt !== undefined
                  ? `Submitted ${formatDayShort(dayKeyOf(item.submittedAt))}, ${formatTime(item.submittedAt)}`
                  : item.kind === "assignment" ? "As Canvas last reported it." : "Submit this in Canvas."}
              </div>
            </div>
          </div>
          {item.kind === "assignment" && (
            <div className="pl-[34px]">
              <SubmissionPanel item={item} />
            </div>
          )}
        </PropertyRow>
      )}

      {/* Actions */}
      <div className="order-3 flex flex-wrap items-center gap-2 border-t border-line py-5">
        <button
          type="button"
          onClick={() => void setDone({ ref, done: !done })}
          className={cn(
            "flex h-8 items-center gap-[7px] rounded-lg border px-3 text-[13px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:ring-offset-1 focus-visible:outline-none",
            done ? "border-line-2 bg-surface text-ink hover:bg-hover" : "border-transparent bg-today text-today-fg hover:opacity-90",
          )}
        >
          <Check className="size-[14px]" />
          {done ? "Mark not done" : "Mark done"}
        </button>
        {!done && (
          <button
            type="button"
            onClick={() => void setPlannedDay({ ref, plannedDay: addDays(today, 1) })}
            className="flex h-8 items-center rounded-lg border border-line-2 bg-surface px-3 text-[13px] font-medium text-ink transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none"
          >
            Move to tomorrow
          </button>
        )}
        {isLocal ? (
          <button
            type="button"
            onClick={() => {
              if (confirm("Delete this task?")) {
                void deleteLocal({ todoId: item.todoId! }).then(() => navigate({ to: "/" }));
              }
            }}
            className="ml-auto flex h-8 items-center gap-[7px] rounded-lg px-[10px] text-[13px] font-medium text-ink-3 transition-colors hover:bg-red-bg hover:text-red focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none"
          >
            <Trash2 className="size-[14px]" />
            Delete
          </button>
        ) : (
          <span className="text-[12px] text-ink-3 md:ml-auto">Canvas todos can't be deleted — only re-planned.</span>
        )}
      </div>
      </div>

      {/* Plan and Notes: compact property rows below xl, so the description
          starts high; at xl a properties rail with stacked labels. */}
      <aside
        aria-label="Plan and notes"
        className="order-1 max-md:order-2 xl:w-[340px] xl:shrink-0 xl:border-l xl:border-line xl:bg-surface"
      >
      {/* At xl a flex column pinned to the viewport below the 64px bar, so
          Notes fills the rail's height and stays in view beside a long
          description. */}
      <div className="contents xl:sticky xl:top-0 xl:flex xl:h-[calc(100dvh-4rem)] xl:flex-col xl:overflow-y-auto xl:px-5 xl:pt-8 xl:pb-6">
      {/* On a phone the plan controls sit in the header, so this row is
          just the subtasks. */}
      <PropertyRow
        title={
          <>
            <span className="md:hidden">Subtasks</span>
            <span className="max-md:hidden">Plan</span>
          </>
        }
        rail
      >
        <PlanControls
          className="max-md:hidden"
          grid="xl"
          dateId="plan-date"
          value={item.plannedDay}
          today={today}
          onPlan={(plannedDay) => void setPlannedDay({ ref, plannedDay })}
        />
        <div className="md:mt-[6px]">
          {item.subtasks.map((s) => (
            <div key={s.id} className="group -mx-2 flex items-center gap-[10px] rounded-md px-2 py-[5px] text-[13.5px] transition-colors hover:bg-hover">
              <button
                type="button"
                onClick={() => void setSubtaskDone({ ref, subtaskId: s.id, done: !s.done })}
                className={cn(
                  "grid size-[15px] shrink-0 place-items-center rounded-[4px] border-[1.5px] border-line-2 transition-colors hover:border-ink-3",
                  s.done && "border-ink-3 bg-ink-3",
                )}
                aria-label={s.done ? "Mark subtask not done" : "Mark subtask done"}
              >
                <Check className={cn("size-[10px] stroke-[2.4] text-today-fg", !s.done && "opacity-0")} />
              </button>
              <span className={cn("text-ink", s.done && "text-ink-3 line-through decoration-line-2")}>{s.title}</span>
              <button
                type="button"
                onClick={() => void removeSubtask({ ref, subtaskId: s.id })}
                className="ml-auto text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 hover:text-ink focus-visible:opacity-100"
                aria-label="Remove subtask"
              >
                <X className="size-[13px]" />
              </button>
            </div>
          ))}
          <AddSubtask onAdd={(title) => void addSubtask({ ref, title })} />
        </div>
      </PropertyRow>

      <PropertyRow title="Notes" rail fill>
        <Notes value={item.notes ?? ""} onSave={(notes) => setNotes({ ref, notes })} />
      </PropertyRow>
      </div>
      </aside>
    </div>
  );
}

/** Reading typography for Canvas-authored HTML. */
const PROSE = cn(
  "max-w-[680px] text-[14px] leading-[1.65] text-ink-2 [overflow-wrap:anywhere]",
  "[&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
  "[&_p]:my-3 [&_strong]:font-semibold [&_strong]:text-ink [&_b]:font-semibold [&_b]:text-ink",
  "[&_h1]:mt-6 [&_h1]:mb-2 [&_h1]:text-[16px] [&_h1]:font-semibold [&_h1]:tracking-[-0.01em] [&_h1]:text-ink",
  "[&_h2]:mt-6 [&_h2]:mb-2 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h2]:tracking-[-0.01em] [&_h2]:text-ink",
  "[&_h3]:mt-5 [&_h3]:mb-2 [&_h3]:text-[14px] [&_h3]:font-semibold [&_h3]:text-ink",
  "[&_h4]:mt-5 [&_h4]:mb-2 [&_h4]:text-[14px] [&_h4]:font-semibold [&_h4]:text-ink",
  "[&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1 [&_li]:pl-1 [&_li::marker]:text-ink-3",
  "[&_a]:font-medium [&_a]:text-ink [&_a]:underline [&_a]:decoration-line-2 [&_a]:underline-offset-[3px] [&_a]:transition-colors hover:[&_a]:decoration-ink",
  "[&_img]:h-auto [&_img]:max-w-full",
  IMAGE_FRAME,
  "[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-line-2 [&_blockquote]:pl-4 [&_blockquote]:text-ink-3",
  "[&_hr]:my-6 [&_hr]:border-line",
  "[&_code]:rounded [&_code]:bg-chip [&_code]:px-1 [&_code]:py-px [&_code]:text-[12.5px]",
  "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-sunken [&_pre]:p-3",
  "[&_table]:my-4 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse [&_table]:text-[13px]",
  "[&_td]:border [&_td]:border-line [&_td]:px-2 [&_td]:py-[6px] [&_th]:border [&_th]:border-line [&_th]:bg-sunken [&_th]:px-2 [&_th]:py-[6px] [&_th]:text-left [&_th]:font-medium [&_th]:text-ink",
);

/**
 * One label style for every section — the Linear-style property sheet: a
 * label column beside its content on desktop, so an empty Plan or Notes costs
 * one line, not a section. On a phone the label sits above, so the content
 * gets the full width; `inline` (Notes) keeps it beside even there.
 */
function PropertyRow({
  title,
  inline = false,
  prose = false,
  rail = false,
  fill = false,
  className,
  children,
}: {
  title: ReactNode;
  inline?: boolean;
  /** Reading content, not controls: more air, label aligned to the first text line. */
  prose?: boolean;
  /** In the xl properties rail: label stacked above, no rule above the first row. */
  rail?: boolean;
  /** The rail's last row: takes the rail's remaining height at xl. */
  fill?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        "grid items-start gap-y-2 border-t border-line py-3 md:grid-cols-[88px_minmax(0,1fr)] md:gap-x-4",
        inline && "grid-cols-[64px_minmax(0,1fr)] gap-x-3",
        prose && "md:py-5",
        rail && "xl:grid-cols-1 xl:py-5 xl:first:border-t-0 xl:first:pt-0",
        fill && "xl:flex-1 xl:grid-rows-[auto_1fr] xl:pb-0",
        className,
      )}
    >
      <h2
        className={cn(
          "text-[13px] leading-[18px] font-semibold tracking-[-0.005em] text-ink",
          prose ? "md:pt-[3px]" : "md:pt-[7px]",
          inline && "pt-[11px]",
          rail && "xl:pt-0",
        )}
      >
        {title}
      </h2>
      <div className={cn("min-w-0", fill && "xl:flex xl:flex-col xl:self-stretch")}>{children}</div>
    </section>
  );
}

/**
 * Today / Tomorrow / Pick a date (and Clear once planned). `grid` sets where
 * the three share one row as equal thirds: always (the phone header) or only
 * at xl (the 300px rail); between, they wrap as a flex row.
 */
function PlanControls({
  value,
  today,
  onPlan,
  grid,
  dateId,
  className,
}: {
  value: string | undefined;
  today: string;
  onPlan: (day: string | null) => void;
  grid: "always" | "xl";
  /** Only the one focused by the P shortcut gets the id. */
  dateId?: string;
  className?: string;
}) {
  const tomorrow = addDays(today, 1);
  return (
    <div
      className={cn(
        grid === "always"
          ? "grid grid-cols-3 gap-[6px]"
          : "flex flex-wrap items-center gap-[6px] xl:grid xl:grid-cols-3",
        className,
      )}
    >
      <QuickPlan label="Today" active={value === today} onClick={() => onPlan(today)} grid={grid} />
      <QuickPlan label="Tomorrow" active={value === tomorrow} onClick={() => onPlan(tomorrow)} grid={grid} />
      <PlanDate id={dateId} value={value} onChange={onPlan} grid={grid} />
      {value !== undefined && (
        <button
          type="button"
          onClick={() => onPlan(null)}
          className={cn(
            "h-10 rounded-lg px-[9px] text-[12.5px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none md:h-8",
            grid === "always"
              ? "col-span-3 -ml-[9px] h-8 justify-self-start"
              : "xl:col-span-3 xl:-ml-[9px] xl:h-7 xl:justify-self-start",
          )}
        >
          Clear
        </button>
      )}
    </div>
  );
}

const PLAN_BUTTON =
  "flex h-10 items-center md:h-8 gap-[6px] rounded-lg border px-[10px] text-[13px] font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-line-2 focus-visible:outline-none";

/** Equal-third cells centre their label and trim the side padding. */
const planCell = (grid: "always" | "xl") => (grid === "always" ? "justify-center px-2" : "xl:justify-center xl:px-2");

function QuickPlan({ label, active, onClick, grid }: { label: string; active: boolean; onClick: () => void; grid: "always" | "xl" }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        PLAN_BUTTON,
        planCell(grid),
        active ? "border-line-2 bg-chip text-ink" : "border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink",
      )}
    >
      {label}
    </button>
  );
}

/**
 * A designed face over the native date input. At rest it reads "Pick a date"
 * or the planned day; once focused (click, or P) the native field shows so the
 * date can be typed, and a click also opens the browser's picker.
 */
function PlanDate({
  id,
  value,
  onChange,
  grid,
}: {
  id?: string;
  value: string | undefined;
  onChange: (day: string | null) => void;
  grid: "always" | "xl";
}) {
  return (
    <label
      className={cn(
        PLAN_BUTTON,
        planCell(grid),
        "group relative min-w-0 cursor-pointer focus-within:ring-2 focus-within:ring-line-2 md:min-w-[124px] xl:min-w-0",
        value !== undefined ? "border-line-2 bg-chip text-ink" : "border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink",
      )}
    >
      {/* A third of the 300px rail fits "Pick a date" only without the icon;
          phones keep it unless the screen is narrower than 375px. */}
      <CalendarDays
        className={cn(
          "size-[14px] shrink-0 text-ink-3 group-focus-within:invisible",
          grid === "always" ? "max-[374px]:hidden" : "xl:hidden",
        )}
      />
      <span className="truncate group-focus-within:invisible">
        {value === undefined ? (
          "Pick a date"
        ) : grid === "always" ? (
          formatDayShort(value)
        ) : (
          <>
            <span className="xl:hidden">{formatDayLong(value)}</span>
            {/* The rail's date cell is a third: "Fri Nov 13". */}
            <span className="max-xl:hidden">{formatDayShort(value)}</span>
          </>
        )}
      </span>
      <input
        id={id}
        type="date"
        aria-label="Planned day"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        onClick={(e) => {
          try {
            e.currentTarget.showPicker();
          } catch {
            // Not supported or not allowed; the native field still works.
          }
        }}
        className="absolute inset-0 cursor-pointer rounded-lg bg-transparent px-[10px] text-[12.5px] text-ink opacity-0 outline-none [color-scheme:light_dark] focus:bg-surface focus:opacity-100"
      />
    </label>
  );
}

/**
 * One status chip style for the header row: 24px, a hairline edge, ink-2
 * text. Only the alarm (overdue, or missing standing in for it) is tinted.
 */
function StatusChip({ alarm, children }: { alarm?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-[5px] rounded-full border px-[9px] text-[12px] font-medium whitespace-nowrap [&_svg]:size-[12px]",
        alarm ? "border-red/25 bg-red-bg text-red" : "border-line-2 text-ink-2",
      )}
    >
      {children}
    </span>
  );
}

/** `merged`: the overdue pill already says "Missing", so this adds nothing. */
function SubmissionChip({ item, merged }: { item: TodoItem; merged: boolean }) {
  switch (item.submission) {
    case "graded":
      return (
        <StatusChip>
          <Check />
          Graded{item.score !== undefined && item.pointsPossible !== undefined ? ` ${item.score}/${item.pointsPossible}` : ""}
        </StatusChip>
      );
    case "submitted":
      return (
        <StatusChip>
          <Check />
          Submitted
        </StatusChip>
      );
    case "missing":
      return merged ? null : <StatusChip alarm>Missing</StatusChip>;
    default:
      return null;
  }
}

function SubmissionIcon({ item }: { item: TodoItem }) {
  const bad = item.submission === "missing" || item.submission === "late";
  const ok = item.submission === "graded" || item.submission === "submitted";
  return (
    <span
      className={cn(
        "mt-px grid size-6 shrink-0 place-items-center rounded-full [&_svg]:size-[13px]",
        bad ? "bg-red-bg text-red" : ok ? "bg-chip text-ink" : "bg-chip text-ink-3",
      )}
      aria-hidden
    >
      {bad ? <AlertCircle /> : ok ? <Check /> : <Circle />}
    </span>
  );
}

function submissionTitle(item: TodoItem): string {
  switch (item.submission) {
    case "graded":
      return item.score !== undefined && item.pointsPossible !== undefined
        ? `Graded — ${item.score}/${item.pointsPossible}`
        : "Graded";
    case "submitted":
      return "Submitted";
    case "missing":
      return "Missing";
    case "late":
      return "Late";
    case "unsubmitted":
      return "Not submitted";
    case "none":
      return "Open in Canvas";
  }
}

function EditableTitle({ title, onSave }: { title: string; onSave: (t: string) => Promise<unknown> }) {
  const [value, setValue, save] = useSourcedDraft("todo:title", title);
  return (
    <input
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        const t = value.trim();
        // A failed save keeps the edit on screen; the next blur retries it.
        if (t.length > 0 && t !== title) save(t, onSave).catch(() => {});
        else setValue(title);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setValue(title);
      }}
      className="-mx-2 mt-[5px] w-[calc(100%+16px)] rounded-md bg-transparent px-2 py-[3px] text-[22px] leading-[1.25] font-semibold tracking-[-0.022em] text-ink transition-colors outline-none hover:bg-hover focus:bg-hover"
      aria-label="Title"
    />
  );
}

/**
 * Input-like surface for Add subtask and Notes: a hairline box at rest that
 * strengthens on hover and focus, so both read as places to type.
 */
const FIELD =
  "rounded-lg border border-line bg-surface transition-colors outline-none hover:border-line-2 hover:bg-hover focus-within:border-line-2 focus-within:bg-surface focus-within:ring-2 focus-within:ring-line focus:border-line-2 focus:bg-surface focus:ring-2 focus:ring-line";

function AddSubtask({ onAdd }: { onAdd: (title: string) => void }) {
  const [value, setValue] = useDraft("todo:subtask", "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = value.trim();
    if (t.length === 0) return;
    onAdd(t);
    setValue("");
  };
  return (
    <form onSubmit={submit} className={cn(FIELD, "mt-1 flex h-10 items-center gap-2 px-[10px] text-[13px] text-ink-3 md:h-8")}>
      <Plus className="size-[14px] shrink-0" />
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Add subtask"
        aria-label="Add subtask"
        className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
      />
    </form>
  );
}

function Notes({ value, onSave }: { value: string; onSave: (v: string) => Promise<unknown> }) {
  const [draft, setDraft, save] = useSourcedDraft("todo:notes", value);
  return (
    <textarea
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        // Send what the server stores (it trims), so its echo is recognised
        // as this save. A failed save keeps the edit; the next blur retries.
        if (draft.trim() !== value.trim()) save(draft.trim(), onSave).catch(() => {});
      }}
      placeholder="Add notes…"
      aria-label="Notes"
      // At least 96px, so it reads as a place to write; grows with the text up
      // to 12 lines. In the xl rail it fills the rail's remaining height.
      rows={Math.max(4, Math.min(12, draft.split("\n").length + 1))}
      className={cn(FIELD, "block min-h-[96px] w-full resize-none px-[10px] py-2 text-[13px] leading-[20px] text-ink-2 placeholder:text-ink-3 xl:min-h-[240px] xl:flex-1")}
    />
  );
}

/** Minimal sanitizer for Canvas HTML: strips scripts, handlers and styles. */
function sanitize(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of doc.querySelectorAll("script, style, iframe, object, embed, link, meta")) el.remove();
  for (const el of doc.body.querySelectorAll("*")) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style") el.removeAttribute(attr.name);
      if ((name === "href" || name === "src") && /^\s*javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
    }
    if (el.tagName === "A") {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noreferrer");
    }
  }
  return doc.body.innerHTML;
}

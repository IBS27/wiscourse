import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { GroupResult, RowResult, Summary } from "../../../convex/lib/grades";
import type { WhatIf } from "./what-if";
import { Letter } from "./bits";
import { todoHref } from "@/lib/course-routes";
import {
  DASH,
  dropRuleLabel,
  dueLabel,
  formatPercent,
  formatPoints,
  groupScoreParts,
  rowPercent,
  rowStateLabel,
  scoreParts,
  weightLabel,
  type RowState,
  type ScoreParts,
} from "@/lib/grades-ui";
import type { Seen } from "@/lib/seen";
import { cn } from "@/lib/utils";

/**
 * Assignment · Score · % · Class median. A row's due date rides after its
 * name, so no column is ever blank. Below `md` the median column folds away
 * and score/percent stack on the right. On desktop the median column is
 * left out when no row in the whole table has one, so every group keeps the
 * same columns and % lands on the content's right edge. Score fits a what-if
 * field plus "/100". Text sits on the page gutter; only the group plates
 * reach 8px past it.
 */
const ROW =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-[2px] md:gap-x-4 md:gap-y-0";
const COLS_MEDIAN = "md:grid-cols-[minmax(0,1fr)_128px_72px_96px]";
const COLS_PLAIN = "md:grid-cols-[minmax(0,1fr)_128px_72px]";
const MOBILE_1 = "col-start-1 row-start-1 md:col-auto md:row-auto";
const MOBILE_3 = "col-start-2 row-start-1 md:col-auto md:row-auto";
const MOBILE_4 = "col-start-2 row-start-2 md:col-auto md:row-auto";

export interface TableFooter {
  label: string;
  sub: string;
  score?: number;
  letter?: string;
  /** The letter is derived from the scale, not sent by Canvas. */
  letterEstimated?: boolean;
}

export function GradebookTable({
  summary,
  whatIf,
  seen,
  footer,
}: {
  summary: Summary;
  /** Present only in what-if mode; every score cell becomes a field. */
  whatIf?: WhatIf;
  seen: Seen;
  /** Omitted when the instructor hides totals. */
  footer?: TableFooter;
}) {
  // Canvas only sends medians for some courses; an all-empty column is noise.
  const hasMedian = summary.groups.some((g) => g.rows.some((r) => r.row.median !== undefined));
  const row = cn(ROW, hasMedian ? COLS_MEDIAN : COLS_PLAIN);
  // Both callbacks are new functions after every edit or seen mark. Rows get
  // ones that never change and call the last rendered version, as an inline
  // handler would.
  const setScore = whatIf?.set;
  const latest = useRef({ setScore, markSeen: seen.mark });
  useLayoutEffect(() => {
    latest.current = { setScore, markSeen: seen.mark };
  }, [setScore, seen.mark]);
  const setEdit = useCallback<WhatIf["set"]>((id, score) => latest.current.setScore?.(id, score), []);
  const markSeen = useCallback<Seen["mark"]>((id, version) => latest.current.markSeen(id, version), []);
  return (
    <div role="table" aria-label="Grades">
      <div
        role="row"
        className={cn(
          row,
          "hidden h-9 border-b border-line text-xs font-medium text-ink-3 md:grid",
        )}
      >
        <span role="columnheader">Assignment</span>
        <span role="columnheader" className="text-right">
          Score
        </span>
        <span role="columnheader" className="text-right">
          %
        </span>
        {hasMedian && (
          <span role="columnheader" className="text-right">
            Class median
          </span>
        )}
      </div>

      {summary.groups.map((group, index) => (
        <GroupSection
          key={group.group.canvasId}
          group={group}
          first={index === 0}
          row={row}
          median={hasMedian}
          whatIf={whatIf}
          setEdit={setEdit}
          markSeen={markSeen}
        />
      ))}

      {footer !== undefined && (
        <div
          role="row"
          className={cn(
            row,
            "mt-4 flex items-center justify-between border-t border-line-2 py-3 text-[13.5px] font-semibold md:grid md:h-12 md:py-0",
          )}
        >
          <div role="rowheader" className="min-w-0 truncate">
            {footer.label}
            <span className="ml-2 text-[12.5px] font-normal text-ink-3">{footer.sub}</span>
          </div>
          <span role="cell" className="hidden md:block" />
          <span
            role="cell"
            aria-colspan={2}
            className="tabular flex items-center justify-end gap-[10px] whitespace-nowrap md:col-[3/-1]"
          >
            {footer.score === undefined ? DASH : formatPercent(footer.score)}
            {footer.letter !== undefined && (
              <Letter letter={footer.letter} estimated={footer.letterEstimated === true} />
            )}
          </span>
        </div>
      )}
    </div>
  );
}

function GroupSection({
  group,
  first,
  row,
  median,
  whatIf,
  setEdit,
  markSeen,
}: {
  group: GroupResult;
  first: boolean;
  /** The table's row grid, with or without the median column. */
  row: string;
  median: boolean;
  whatIf?: WhatIf;
  setEdit: WhatIf["set"];
  markSeen: Seen["mark"];
}) {
  const weight = weightLabel(group.weight);
  const drops = dropRuleLabel(group.group);
  const subtotal = groupScoreParts(group);

  return (
    <>
      <div
        role="row"
        className={cn(
          row,
          // The plate reaches 8px past the gutter so its text stays on it.
          "-mx-2 rounded-lg bg-sunken px-2 py-[9px] dark:bg-hover text-[14px] font-semibold md:h-10 md:py-0",
          first ? "mt-3" : "mt-6",
        )}
      >
        <div
          role="rowheader"
          className={cn(MOBILE_1, "flex min-w-0 flex-col gap-y-[1px] md:flex-row md:items-baseline md:gap-x-2")}
        >
          <span className="min-w-0 truncate">{group.group.name}</span>
          {(weight !== undefined || drops !== undefined) && (
            <span className="min-w-0 truncate text-xs font-normal text-ink-3">
              {[weight === undefined ? undefined : `${weight} of grade`, drops]
                .filter((part): part is string => part !== undefined)
                .join(" · ")}
            </span>
          )}
        </div>
        <div
          role="cell"
          className={cn(
            MOBILE_3,
            "tabular text-right whitespace-nowrap",
            subtotal === undefined && "text-xs font-normal text-ink-3",
          )}
        >
          {subtotal === undefined ? "not yet graded" : <Score parts={subtotal} />}
          {group.percent !== undefined && (
            <span className="font-normal text-ink-3 md:hidden"> · {formatPercent(group.percent)}</span>
          )}
        </div>
        <span role="cell" className="tabular hidden text-right md:block">
          {group.percent === undefined ? "" : formatPercent(group.percent)}
        </span>
        {median && <span role="cell" className="hidden md:block" />}
      </div>

      {group.rows.map((result) => (
        <AssignmentRow
          key={result.row.canvasId}
          {...rowCells(result, whatIf !== undefined)}
          grid={row}
          median={median}
          edit={whatIf?.edits.get(result.row.canvasId)}
          version={whatIf?.version}
          setEdit={whatIf === undefined ? undefined : setEdit}
          markSeen={markSeen}
        />
      ))}
    </>
  );
}

/** Everything a row draws from its assignment, already worded. */
interface RowCells {
  canvasId: number;
  name: string;
  /** The version a click marks as seen; undefined until Canvas posts it. */
  postedVersion: string | undefined;
  due: string | undefined;
  state: string | undefined;
  stateTone: RowState["tone"] | undefined;
  dropped: boolean;
  counted: boolean;
  /** The score cell's `ScoreParts`; Canvas's own score in what-if mode. */
  scoreValue: string;
  scoreOf: string | undefined;
  scoreMuted: boolean;
  percent: string;
  medianScore: string | undefined;
}

function rowCells(result: RowResult, editing: boolean): RowCells {
  const row = result.row;
  const state = rowStateLabel(result);
  const score = scoreParts(row, editing ? row.score : result.effectiveScore);
  const percent = rowPercent(row, result.effectiveScore);
  return {
    canvasId: row.canvasId,
    name: row.name,
    postedVersion: row.postedAt === undefined ? undefined : String(row.postedAt),
    due: dueLabel(row),
    state: state?.label,
    stateTone: state?.tone,
    dropped: result.dropped,
    counted: result.counted,
    scoreValue: score.value,
    scoreOf: score.of,
    scoreMuted: score.muted,
    percent: percent === undefined ? "" : formatPercent(percent),
    medianScore: row.median === undefined ? undefined : formatPoints(row.median),
  };
}

/**
 * Plain `memo`, no comparator: every prop is a string, number, boolean or
 * stable function, so a row renders exactly when something it draws changes.
 * Never pass it `RowResult`, `GradeRow` or `WhatIf`: those are new objects on
 * every keystroke or sync, and would render every row again.
 */
const AssignmentRow = memo(function AssignmentRow({
  canvasId,
  name,
  postedVersion,
  due,
  state,
  stateTone,
  dropped,
  counted,
  scoreValue,
  scoreOf,
  scoreMuted,
  percent,
  medianScore,
  grid,
  median,
  edit,
  version,
  setEdit,
  markSeen,
}: RowCells & {
  grid: string;
  /** The table has a median column. */
  median: boolean;
  /** This row's own hypothetical score, if any. */
  edit: number | undefined;
  version: number | undefined;
  /** Present only in what-if mode; the score cell becomes a field. */
  setEdit: WhatIf["set"] | undefined;
  markSeen: Seen["mark"];
}) {
  const score = { value: scoreValue, of: scoreOf, muted: scoreMuted };

  return (
    <div
      role="row"
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 41px" }}
      className={cn(
        grid,
        "border-b border-line py-[9px] text-[13px] transition-colors hover:bg-hover md:py-0",
        setEdit === undefined ? "md:h-10" : "md:min-h-[46px] md:py-[6px]",
      )}
    >
      <div
        role="rowheader"
        // Phones: the name gets its own line; date and status wrap beneath it.
        className={cn(MOBILE_1, "flex min-w-0 items-center gap-2 max-md:flex-wrap max-md:gap-y-[2px]")}
      >
        <Link
          to={todoHref("assignment", canvasId)}
          onClick={() => {
            if (postedVersion !== undefined) markSeen(canvasId, postedVersion);
          }}
          // A grade table has no unread state: every row is one regular weight.
          className="truncate text-[14px] text-ink no-underline hover:underline hover:underline-offset-4 max-md:basis-full"
        >
          {name}
        </Link>
        {due !== undefined && (
          <span className="shrink-0 text-[12.5px] whitespace-nowrap text-ink-3 md:pl-1">{due}</span>
        )}
        {state !== undefined &&
          (dropped ? (
            // A dropped score is decided, not wrong: a quiet pill, never a strike.
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-chip px-[7px] text-[12px] text-ink-3">
              {state}
            </span>
          ) : (
            <span
              className={cn(
                "shrink-0 text-[12px] font-medium",
                stateTone === "red" ? "text-red" : "text-ink-3",
              )}
            >
              {state}
            </span>
          ))}
        {edit !== undefined && (
          <>
            <span className="size-[5px] shrink-0 rounded-full bg-ink-2" aria-hidden />
            <span className="sr-only">edited</span>
          </>
        )}
      </div>

      <div
        role="cell"
        className={cn(
          MOBILE_3,
          "tabular flex flex-col items-end justify-center gap-[1px] text-right whitespace-nowrap",
        )}
      >
        {setEdit === undefined ? (
          <span className={cn(dropped && "font-normal text-ink-3")}>
            <Score parts={score} />
          </span>
        ) : (
          <WhatIfCell
            key={version}
            canvasId={canvasId}
            name={name}
            counted={counted}
            original={score}
            edit={edit}
            setEdit={setEdit}
          />
        )}
      </div>

      <div
        role="cell"
        className={cn(
          MOBILE_4,
          "tabular text-right text-xs text-ink-3 md:text-[13px]",
          !dropped && "md:text-ink-2",
        )}
      >
        {percent}
        {medianScore !== undefined && (
          <span className="text-ink-3 md:hidden"> · med {medianScore}</span>
        )}
      </div>

      {median && (
        <div role="cell" className="tabular hidden text-right text-[12.5px] text-ink-3 md:block">
          {medianScore}
        </div>
      )}
    </div>
  );
});

function Score({ parts }: { parts: ScoreParts }) {
  return (
    <span className={parts.muted ? "font-normal text-ink-3" : undefined}>
      {parts.value}
      {parts.of !== undefined && <span className="font-normal text-ink-3">{parts.of}</span>}
    </span>
  );
}

/**
 * A plain non-negative decimal. `Number()` alone would swallow "-3", " 9e2"
 * and "" into numbers nobody typed, so the field parses its own text.
 */
const SCORE = /^(\d+(\.\d*)?|\.\d+)$/;

function parseScore(text: string): number | undefined {
  const trimmed = text.trim();
  if (!SCORE.test(trimmed)) return undefined;
  const value = Number(trimmed);
  // No upper bound: extra credit is a real thing instructors award.
  return Number.isFinite(value) ? value : undefined;
}

/** A score cell in what-if mode: a field, plus what Canvas actually says. */
function WhatIfCell({
  canvasId,
  name,
  counted,
  original,
  edit,
  setEdit,
}: {
  canvasId: number;
  name: string;
  counted: boolean;
  /** Canvas's own score. */
  original: ScoreParts;
  edit: number | undefined;
  setEdit: WhatIf["set"];
}) {
  // Controlled, and remounted by `key={whatIf.version}` when "Reset all"
  // clears everything — so a half-typed "9." survives its own round trip.
  const [draft, setDraft] = useState(() => (edit === undefined ? "" : String(edit)));
  const invalid = draft.trim() !== "" && parseScore(draft) === undefined;

  const commit = (text: string) => {
    setDraft(text);
    // Anything we cannot read is not a hypothetical: the row falls back to
    // Canvas rather than keeping a stale number the student can no longer see.
    setEdit(canvasId, parseScore(text));
  };

  return (
    <>
      <span className="flex items-center gap-1">
        <input
          type="text"
          inputMode="decimal"
          aria-label={`What-if score for ${name}`}
          aria-invalid={invalid || undefined}
          value={draft}
          disabled={!counted}
          placeholder={counted ? "try a score" : original.value}
          onChange={(event) => commit(event.target.value)}
          className={cn(
            "tabular h-7 w-[84px] shrink-0 rounded-md border bg-surface px-2 transition-colors text-right text-[13px] font-medium text-ink outline-none placeholder:text-[12px] placeholder:font-normal placeholder:text-ink-3 focus:ring-[3px] disabled:border-line disabled:bg-transparent disabled:opacity-60",
            invalid
              ? "border-red text-red focus:border-red focus:ring-red/20"
              : "border-line-2 focus:border-ink focus:ring-ink/10",
          )}
        />
        {original.of !== undefined && (
          <span className="shrink-0 font-normal text-ink-3">{original.of}</span>
        )}
      </span>
      {invalid ? (
        <span className="text-[11px] font-normal text-red">needs a number</span>
      ) : (
        edit !== undefined && (
          <span className="text-[11px] font-normal text-ink-3">was {original.value}</span>
        )
      )}
    </>
  );
}

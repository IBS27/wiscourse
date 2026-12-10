import { memo, useMemo } from "react";
import type { TodoItem } from "../../../convex/todos";
import { itemsByDay, weekDays } from "@/lib/agenda";
import { formatWeekday } from "@/lib/dates";
import { useCourses } from "@/lib/hooks";
import { cn } from "@/lib/utils";

export const WeekStrip = memo(function WeekStrip({
  items,
  todayKey,
  now,
  selected,
  onSelect,
  compact = false,
}: {
  items: TodoItem[];
  todayKey: string;
  now: number;
  selected: string | null;
  onSelect: (day: string | null) => void;
  compact?: boolean;
}) {
  const { color } = useCourses();
  const days = useMemo(() => weekDays(todayKey), [todayKey]);
  const byDay = useMemo(() => itemsByDay(items, days, todayKey, now), [items, days, todayKey, now]);

  return (
    <div className={cn("grid grid-cols-7 gap-1 border-b border-line px-3 py-0 md:px-5 md:py-2", compact && "gap-1 px-3 pt-[2px]")}>
      {days.map((day) => {
        const isToday = day === todayKey;
        const isPast = day < todayKey;
        const isSelected = selected === day;
        const dayItems = byDay.get(day) ?? [];
        // One dot per course, in first-seen order.
        const colors: string[] = [];
        for (const it of dayItems) {
          const c = color(it.courseCanvasId);
          if (!colors.includes(c)) colors.push(c);
        }
        const shown = colors.slice(0, 4);
        const more = colors.length - shown.length;
        const dow = formatWeekday(day);
        return (
          <button
            key={day}
            type="button"
            onClick={() => onSelect(isSelected ? null : day)}
            className={cn(
              "rounded-[10px] px-1 py-px text-center transition-colors hover:bg-hover md:py-[5px]",
              isSelected && "bg-hover shadow-[inset_0_0_0_1px_var(--line-2)]",
            )}
          >
            <div className="flex items-center justify-center gap-[6px] max-sm:flex-col max-sm:gap-0">
              <span className={cn("text-[12px] font-medium max-sm:text-[11px] max-sm:leading-[14px] text-ink-3", isToday && "font-semibold text-ink")}>
                {compact ? dow[0] : dow}
              </span>
              <span
                className={cn(
                  "grid size-[22px] place-items-center rounded-full text-[13.5px] font-semibold tracking-[-0.02em] tabular md:size-6",
                  compact && "size-[26px]",
                  isPast && "font-medium text-ink-3",
                  isToday && "bg-today text-today-fg",
                )}
              >
                {Number(day.slice(-2))}
              </span>
            </div>
            <div className="mt-px flex h-[6px] items-center justify-center gap-[3px] md:mt-[3px]">
              {shown.map((c) => (
                <i
                  key={c}
                  className={cn("block size-[6px] rounded-full", isPast && "opacity-60")}
                  style={{ background: c }}
                />
              ))}
              {more > 0 && (
                <span className="ml-px text-[10px] font-semibold tracking-[-0.02em] text-ink-3">+{more}</span>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
});

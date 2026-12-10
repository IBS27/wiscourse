import { useMemo } from "react";
import { Clock } from "lucide-react";
import {
  groupModulesByWeek,
  itemCountLabel,
  lockReason,
  moduleProgress,
  moduleTopic,
  showsItemIcons,
  type ModuleDoc,
  type ModuleWithItems,
} from "./module-utils";
import { ModuleRow } from "./module-row";
import { Meter } from "@/components/grades/bits";
import type { ModuleRowContext } from "./module-context";
import { startOfMondayWeek } from "@/lib/dates";
import { cn } from "@/lib/utils";

/**
 * Modules as a term calendar (design 2-C); the current week is picked out in
 * the course color. Locked weeks stay collapsed to one line: there is nothing
 * to open yet, only a date to know.
 */
export function ModuleTimeline({
  modules,
  ctx,
  courseStartKey,
  todayKey,
}: {
  modules: ModuleWithItems[];
  ctx: ModuleRowContext;
  courseStartKey: string | undefined;
  todayKey: string;
}) {
  const groups = useMemo(
    () => groupModulesByWeek(modules, courseStartKey),
    [modules, courseStartKey],
  );
  const byId = useMemo(
    () => new Map<number, ModuleDoc>(modules.map((m) => [m.canvasId, m])),
    [modules],
  );
  const thisWeek = useMemo(() => startOfMondayWeek(todayKey), [todayKey]);
  const showIcon = useMemo(() => showsItemIcons(modules), [modules]);

  return (
    <div className="pb-6">
      {groups.map((group) => {
        const current = group.weekStart === thisWeek;
        const open = group.modules.filter((m) => m.state !== "locked");
        let viewed = 0;
        let total = 0;
        for (const m of open) {
          const progress = moduleProgress(m, ctx.isSeen);
          viewed += progress.viewed;
          total += progress.total;
        }

        return (
          <section
            key={group.key}
            className={cn(
              "relative grid grid-cols-1 after:absolute after:right-4 after:bottom-0 after:left-4 after:h-px after:bg-line md:grid-cols-[132px_minmax(0,1fr)] md:px-6 md:after:right-6 md:after:left-6",
              current && "bg-sunken",
            )}
          >
            <div className="px-4 pt-[14px] pb-1 text-[12.5px] text-ink-3 md:px-0 md:py-[14px] md:pr-4">
              <b
                className={cn(
                  "inline-flex items-center gap-[6px] text-[13.5px] font-semibold tracking-[-0.01em] md:flex",
                  group.weekStart === undefined && !current ? "text-ink-3" : "text-ink",
                )}
              >
                {current && <span className="size-[6px] rounded-full bg-c" aria-hidden />}
                {group.label}
              </b>
              {current && (
                <span className="text-ink-2 md:block">
                  <span className="md:hidden"> · </span>
                  This week
                </span>
              )}
              {group.range !== undefined && (
                <span className="md:block">
                  <span className="md:hidden"> · </span>
                  {group.range}
                </span>
              )}
              {total > 0 && !ctx.seenLoading && (
                <span className="tabular md:mt-[6px] md:block">
                  <span className="md:hidden"> · </span>
                  <Meter
                    fraction={viewed / total}
                    tone="neutral"
                    className="mb-[5px] hidden w-[88px] md:block"
                  />
                  {viewed === total ? "Done" : `${viewed} of ${total} viewed`}
                </span>
              )}
            </div>

            <div className="py-[6px] md:border-l md:border-line">
              {group.modules.map((module) => (
                <ModuleBlock
                  key={module.canvasId}
                  module={module}
                  ctx={ctx}
                  byId={byId}
                  groupLabel={group.label}
                  current={current}
                  showIcon={showIcon}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function ModuleBlock({
  module,
  ctx,
  byId,
  groupLabel,
  current,
  showIcon,
}: {
  module: ModuleWithItems;
  ctx: ModuleRowContext;
  byId: Map<number, ModuleDoc>;
  groupLabel: string;
  /** Inside the current week, whose `bg-sunken` matches `bg-hover` in light mode. */
  current: boolean;
  showIcon: boolean;
}) {
  const topic = moduleTopic(module.name);
  const title = topic === "" ? module.name : topic;

  if (module.state === "locked") {
    return (
      <LockedRow
        id={`module-${module.canvasId}`}
        title={title}
        detail={lockReason(module, byId)}
        meta={itemCountLabel(module)}
      />
    );
  }

  return (
    <div id={`module-${module.canvasId}`} className="scroll-mt-24">
      {topic !== "" && topic !== groupLabel && (
        <div className="px-4 pt-2 pb-[2px] text-[12.5px] font-medium text-ink-2 md:pl-[30px]">
          {title}
        </div>
      )}
      {module.items.map((item) => (
        <ModuleRow
          key={item.canvasId}
          item={item}
          ctx={ctx}
          dense
          showIcon={showIcon}
          className={current ? "hover:bg-surface" : undefined}
        />
      ))}
    </div>
  );
}

/** A locked module, collapsed to a single row. */
function LockedRow({
  id,
  title,
  detail,
  meta,
}: {
  id: string;
  title: string;
  detail: string;
  meta: string;
}) {
  return (
    <div
      id={id}
      className="flex scroll-mt-24 items-center gap-[10px] py-2 pr-4 pl-[30px] text-[13px] text-ink-3"
    >
      <span className="-ml-4 size-[6px] shrink-0" aria-hidden />
      <Clock className="size-[14px] shrink-0" />
      <span className="truncate">
        {title} · {detail}
      </span>
      <span className="tabular ml-auto shrink-0 text-[12px] whitespace-nowrap text-ink-3">
        {meta}
      </span>
    </div>
  );
}

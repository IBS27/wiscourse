import { createElement, memo, type CSSProperties, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, Check, ChevronRight, Clock, type LucideIcon } from "lucide-react";
import { Pill } from "@/components/app/bits";
import type { ModuleRowContext } from "./module-context";
import {
  itemIcon,
  itemStatus,
  itemTarget,
  type ItemStatus,
  type ItemTarget,
  type ModuleItemDoc,
} from "./module-utils";
import { cn } from "@/lib/utils";

/** One Canvas indent level, in px. */
const INDENT = 16;

/**
 * One module item. The page renders again on every clock tick, seen mark and
 * sync, so this part only works out what the row should say and leaves the
 * drawing to a memoized row.
 */
export function ModuleRow({
  item,
  ctx,
  dense = false,
  showIcon = true,
  className,
}: {
  item: ModuleItemDoc;
  ctx: ModuleRowContext;
  /** The timeline's tighter gutter, without the row rule. */
  dense?: boolean;
  /** Off when every row in the list would draw the same icon. */
  showIcon?: boolean;
  className?: string;
}) {
  const target = itemTarget(item, ctx.courseId);
  const status = itemStatus(item, ctx.status);
  return (
    <ModuleRowView
      canvasId={item.canvasId}
      title={item.title}
      indent={item.indent}
      header={item.type === "SubHeader"}
      icon={showIcon ? itemIcon(item) : undefined}
      targetKind={target.kind}
      href={target.kind === "internal" ? target.to : target.kind === "external" ? target.href : ""}
      file={target.kind === "internal" ? target.search?.file : undefined}
      statusKind={status.kind}
      statusText={status.kind === "text" ? status.text : ""}
      open={ctx.open}
      dense={dense}
      className={className}
    />
  );
}

/**
 * Type icon · title · meta.
 *
 * Plain `memo`, no comparator: every prop is a string, number, boolean or
 * stable function, so a row renders exactly when something it draws changes.
 * Never pass it the item, target, status or context: those are new objects on
 * every tick or sync, and would render every row again.
 */
const ModuleRowView = memo(function ModuleRowView({
  canvasId,
  title,
  indent,
  header,
  icon,
  targetKind,
  href,
  file,
  statusKind,
  statusText,
  open,
  dense,
  className,
}: {
  canvasId: number;
  title: string;
  indent: number;
  /** A Canvas sub-header: a label, not a link. */
  header: boolean;
  icon: LucideIcon | undefined;
  targetKind: ItemTarget["kind"];
  /** The route path or outside URL; empty when there is nowhere to go. */
  href: string;
  /** The Files tab's `?file=`. */
  file: number | undefined;
  statusKind: ItemStatus["kind"];
  statusText: string;
  open: (itemCanvasId: number) => void;
  dense: boolean;
  className?: string;
}) {
  const id = `item-${canvasId}`;
  // `--pl` is the icon column: under the module title in the accordion,
  // tighter in the timeline. Indents step in from there, each level with a
  // guide down its parent's icon column so the step reads as nesting.
  const style = { paddingLeft: `calc(var(--pl) + ${indent * INDENT}px)` } as CSSProperties;
  const guides = Array.from({ length: indent }, (_, level) => (
    <span
      key={level}
      aria-hidden
      className="pointer-events-none absolute inset-y-0 w-px bg-line"
      style={{ left: `calc(var(--pl) + ${level * INDENT + 7}px)` }}
    />
  ));
  const gutter = dense
    ? "[--pl:30px] pr-4"
    : "[--pl:40px] pr-4 md:[--pl:48px] md:pr-6";

  if (header) {
    return (
      <div
        id={id}
        className={cn(
          "relative scroll-mt-24 pt-4 pb-[6px] text-[12.5px] font-medium text-ink-2",
          gutter,
          className,
        )}
        style={style}
      >
        {guides}
        {title}
      </div>
    );
  }

  const target: ItemTarget =
    targetKind === "internal"
      ? { kind: "internal", to: href, search: file === undefined ? undefined : { file } }
      : targetKind === "external"
        ? { kind: "external", href }
        : { kind: "none" };

  return (
    <ItemLink
      id={id}
      target={target}
      onOpen={() => open(canvasId)}
      className={cn(
        "group/row relative flex min-h-11 scroll-mt-24 items-center gap-[10px] py-[10px] text-[14px] leading-[1.4] tracking-[-0.006em] text-ink transition-colors outline-none",
        target.kind !== "none" && "hover:bg-hover focus-visible:bg-hover",
        gutter,
        // Hairline above each row, inset to the title column.
        !dense &&
          "before:absolute before:top-0 before:right-4 before:h-px before:bg-line md:before:right-6",
        !dense && (icon !== undefined ? "before:left-[calc(var(--pl)+25px)]" : "before:left-(--pl)"),
        className,
      )}
      style={style}
    >
      {guides}
      {icon !== undefined &&
        createElement(icon, {
          className: "size-[15px] shrink-0 text-ink-3",
          "aria-hidden": true,
        })}
      {/* One weight for every item: the module's progress says what's been viewed. */}
      <span className="line-clamp-2 min-w-0 md:truncate">{title}</span>
      {target.kind === "external" && (
        <ArrowUpRight className="-ml-[4px] size-3 shrink-0 text-ink-3" />
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
        <StatusMeta
          status={statusKind === "text" ? { kind: "text", text: statusText } : { kind: statusKind }}
        />
        {target.kind === "internal" && (
          <ChevronRight
            className="-mr-[2px] size-[15px] text-ink-3 opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100"
            aria-hidden
          />
        )}
      </span>
    </ItemLink>
  );
});

/** The three shapes a module target comes in: a route, Canvas, or nowhere. */
export function ItemLink({
  target,
  onOpen,
  id,
  className,
  style,
  children,
}: {
  target: ItemTarget;
  onOpen?: () => void;
  id?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  if (target.kind === "internal") {
    return (
      <Link
        id={id}
        to={target.to}
        search={target.search ?? {}}
        onClick={onOpen}
        className={className}
        style={style}
      >
        {children}
      </Link>
    );
  }
  if (target.kind === "external") {
    return (
      <a
        id={id}
        href={target.href}
        target="_blank"
        rel="noreferrer"
        onClick={onOpen}
        className={className}
        style={style}
      >
        {children}
      </a>
    );
  }
  return (
    <div id={id} className={className} style={style}>
      {children}
    </div>
  );
}

function StatusMeta({ status }: { status: ItemStatus }) {
  if (status.kind === "none") return null;
  return (
    <span className="tabular text-[12.5px] whitespace-nowrap text-ink-3">
      {status.kind === "overdue" ? (
        <span className="flex items-center gap-[5px] text-ink-2">
          <Clock className="size-3 text-red" aria-hidden />
          Overdue
        </span>
      ) : status.kind === "submitted" ? (
        <Pill className="h-[20px] text-[12px]">
          <Check />
          Submitted
        </Pill>
      ) : (
        status.text
      )}
    </span>
  );
}

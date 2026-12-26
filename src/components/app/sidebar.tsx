import { useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { ChevronRight, Search } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { Logo } from "@/components/logo";
import { CountBadge, Dot, Kbd } from "./bits";
import { NAV, useNavCounts } from "./nav";
import { ProfileMenu } from "./profile-menu";
import { useWarmQuery } from "@/lib/convex-query";
import { needsFactsQuery, needsFrontQuery } from "@/lib/course-queries";
import { courseColorVar, courseLabel, courseStyle, courseTitle, useCourses } from "@/lib/hooks";
import { openSearch } from "@/lib/search-context";
import { cn } from "@/lib/utils";
import type { Course } from "@/lib/hooks";

const NAV_ACTIVE =
  "bg-[color-mix(in_oklab,var(--ink)_7%,var(--sidebar))] font-semibold text-ink hover:bg-[color-mix(in_oklab,var(--ink)_7%,var(--sidebar))] dark:bg-hover dark:hover:bg-hover";
// The same look keyed off the link's data-status, so it always beats the base colour.
const NAV_ACTIVE_DATA =
  "data-[status=active]:bg-[color-mix(in_oklab,var(--ink)_7%,var(--sidebar))] data-[status=active]:font-semibold data-[status=active]:text-ink dark:data-[status=active]:bg-hover";

export function Sidebar() {
  const underHome = useRouterState({ select: (st) => st.location.pathname.startsWith("/todo") });
  const { visible, other, termName } = useCourses();
  const counts = useNavCounts();
  const warm = useWarmQuery();

  const warmRoute = (to: string) => {
    if (to === "/grades") warm(api.grades.index, {});
    else if (to === "/calendar") warm(api.meetings.list, {});
    else if (to === "/ask") warm(api.assistant.threads, {});
    else if (to === "/courses") {
      const ids = [...visible, ...other].map((c) => c.canvasId);
      if (ids.length > 0) warm(api.files.freshByCourses, { courseCanvasIds: ids });
    }
  };

  return (
    <aside className="hidden h-dvh w-[238px] shrink-0 flex-col border-r border-line bg-sidebar px-[10px] pt-[14px] pb-3 md:flex">
      <div className="flex items-center justify-between px-[6px] pt-[2px] pb-4">
        <Link to="/" className="text-[16px]">
          <Logo />
        </Link>
        <button
          type="button"
          onClick={() => openSearch()}
          onMouseEnter={() => void import("@/components/search/command-palette-dialog")}
          aria-label="Search"
          className="group flex items-center gap-[6px] text-ink-3 hover:text-ink-2"
        >
          <Search className="size-[14px]" />
          <Kbd className="group-hover:text-ink-2">⌘K</Kbd>
        </button>
      </div>

      <nav className="flex flex-col gap-px">
        {NAV.map(({ to, label, icon: Icon, ...rest }) => {
          const n = to === "/" ? counts.home : to === "/inbox" ? counts.inbox : 0;
          return (
            <Link
              key={to}
              to={to}
              activeOptions={{ exact: "exact" in rest && rest.exact }}
              onMouseEnter={() => warmRoute(to)}
              onFocus={() => warmRoute(to)}
              className={cn(
                "flex h-8 items-center gap-[10px] rounded-lg px-2 text-[13.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink",
                NAV_ACTIVE_DATA,
                // A to-do opens from Home's agenda, so Home stays selected while it's open.
                to === "/" && underHome && NAV_ACTIVE,
              )}
            >
              <Icon className="size-4" />
              {label}
              <CountBadge n={n} className="ml-auto font-medium text-ink-2 tabular" />
              {to === "/ask" && <Kbd className="ml-auto">⌘J</Kbd>}
            </Link>
          );
        })}
      </nav>

      {visible.length > 0 && (
        <>
          <div className="flex items-center justify-between px-2 pt-6 pb-[6px] text-[12px] font-medium text-ink-3">
            <span>Courses</span>
            {termName && <span className="text-[12.5px] font-normal">{termName}</span>}
          </div>
          <div className="flex flex-col">
            {visible.map((c) => (
              <CourseLink key={c.canvasId} course={c} />
            ))}
          </div>
        </>
      )}
      {other.length > 0 && <OtherCourses courses={other} />}

      <div className="mt-auto">
        <ProfileMenu />
      </div>
    </aside>
  );
}

function CourseLink({ course: c }: { course: Course }) {
  const label = courseLabel(c);
  const warm = useWarmQuery();
  const warmCourse = () => {
    warm(api.courses.hub, { canvasId: c.canvasId });
    if (needsFactsQuery(c)) warm(api.courses.facts, { canvasId: c.canvasId });
    warm(api.modules.listByCourse, { courseCanvasId: c.canvasId });
    if (needsFrontQuery(c)) warm(api.pages.front, { courseCanvasId: c.canvasId });
    warm(api.courseInterpretations.get, { courseCanvasId: c.canvasId });
    warm(api.grades.summary, { courseCanvasId: c.canvasId });
  };
  return (
    <Link
      to="/courses/$courseId"
      params={{ courseId: String(c.canvasId) }}
      title={courseTitle(c)}
      onMouseEnter={warmCourse}
      onFocus={warmCourse}
      className="flex h-[30px] items-center gap-[9px] rounded-lg px-2 text-[13px] text-ink-2 transition-colors hover:bg-hover"
      activeProps={{
        className: "bg-[color-mix(in_oklab,var(--ink)_7%,var(--sidebar))] font-semibold text-ink! hover:bg-[color-mix(in_oklab,var(--ink)_7%,var(--sidebar))] dark:bg-hover dark:hover:bg-hover",
      }}
      style={courseStyle(courseColorVar(c.color))}
    >
      <Dot />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </Link>
  );
}

// Orientation, advising and student-org courses Canvas keeps "active"
// forever, folded so the term's real courses own the sidebar.
function OtherCourses({ courses }: { courses: Course[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-[14px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex h-[30px] w-full items-center gap-[6px] rounded-lg px-2 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
      >
        <ChevronRight
          className={cn("size-[12px] transition-transform", open && "rotate-90")}
          aria-hidden
        />
        <span>Other</span>
        <span className="ml-auto text-[12px] font-normal tabular">
          {courses.length}
        </span>
      </button>
      {open && (
        <div className="flex flex-col">
          {courses.map((c) => (
            <CourseLink key={c.canvasId} course={c} />
          ))}
        </div>
      )}
    </div>
  );
}

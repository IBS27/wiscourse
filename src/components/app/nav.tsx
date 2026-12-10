import { useMemo } from "react";
import { useInboxFeed, useTodoList } from "@/lib/list-queries";
import {
  BarChart3,
  BookOpen,
  CalendarDays,
  Home,
  Inbox,
  ListChecks,
  MessageCircle,
} from "lucide-react";
import { agendaDay } from "@/lib/agenda";
import { useNow, useToday } from "@/lib/hooks";

export const NAV = [
  { to: "/", label: "Home", icon: Home, exact: true },
  { to: "/inbox", label: "Inbox", icon: Inbox },
  // Exact in the sidebar: on a course page the course's own row is the one
  // active item, not "Courses" as well.
  { to: "/courses", label: "Courses", icon: BookOpen, exact: true },
  { to: "/tasks", label: "Tasks", icon: ListChecks },
  { to: "/grades", label: "Grades", icon: BarChart3 },
  { to: "/calendar", label: "Calendar", icon: CalendarDays },
  { to: "/ask", label: "Ask", icon: MessageCircle },
] as const;

export const MOBILE_TABS = ["/", "/inbox", "/courses", "/calendar"] as const;
/** Behind the phone's fifth "More" tab. */
export const MOBILE_MORE = ["/grades", "/tasks", "/ask"] as const;

/** Badge counts for the nav: open items due/overdue today, unseen feed items. */
export function useNavCounts(): { home: number; inbox: number } {
  const items = useTodoList();
  const feed = useInboxFeed();
  const today = useToday();
  const now = useNow();
  const home = useMemo(() => {
    if (!items) return 0;
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.doneAt !== undefined) continue;
      const day = agendaDay(item, today, now);
      if (day === "overdue" || day === today) count++;
    }
    return count;
  }, [items, today, now]);
  const inbox = useMemo(() => {
    if (!feed) return 0;
    let count = 0;
    for (let i = 0; i < feed.length; i++) {
      if (!feed[i].seen) count++;
    }
    return count;
  }, [feed]);
  return { home, inbox };
}

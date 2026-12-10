import { DraftRoute } from "@/lib/drafts";
import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { createRootRoute, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Sidebar } from "@/components/app/sidebar";
import { QuickAddProvider } from "@/components/app/quick-add";
import { CommandPalette } from "@/components/search/command-palette";
import { useActivityHeartbeat } from "@/lib/activity";
import { CoursesProvider, useIsMobile } from "@/lib/hooks";
import { useTimeZonePreference } from "@/lib/time-zone";
import { cn } from "@/lib/utils";

const LazyBottomTabs = lazy(() =>
  import("@/components/app/bottom-tabs").then((m) => ({ default: m.BottomTabs })),
);

export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  // Chats own the full screen on mobile: the composer sits where the tabs would.
  const inAsk = useRouterState({ select: (s) => s.location.pathname.startsWith("/ask") });
  const mobile = useIsMobile();
  // Quick-add is app-wide: its draft stays outside the route scope, so it
  // stays open across navigation as before.
  return (
    <CoursesProvider>
      <QuickAddProvider>
        <TimeZoneSync />
        <ActivityHeartbeat />
        <AskShortcut />
        <RouteDraftBoundary>
          <div className="flex min-h-dvh">
            {!mobile && <Sidebar />}
            <main
              className={cn(
                "flex min-h-dvh min-w-0 flex-1 flex-col md:h-dvh md:overflow-y-auto md:pb-0",
                inAsk ? "h-dvh" : "pb-[calc(96px+env(safe-area-inset-bottom))]",
              )}
            >
              <Outlet />
            </main>
          </div>
          {mobile && !inAsk && (
            <Suspense fallback={null}>
              <LazyBottomTabs />
            </Suspense>
          )}
          <CommandPalette />
        </RouteDraftBoundary>
      </QuickAddProvider>
    </CoursesProvider>
  );
}

/** Isolates pathname subscriptions so navigation does not re-render RootLayout. */
function RouteDraftBoundary({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return <DraftRoute path={pathname}>{children}</DraftRoute>;
}

/** ⌘J starts a new chat from anywhere, even while typing. */
function AskShortcut() {
  const navigate = useNavigate();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "j" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        void navigate({ to: "/ask" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
  return null;
}

/** Keeps the display zone in step with the saved preference. Renders nothing. */
function TimeZoneSync() {
  useTimeZonePreference();
  return null;
}

/** Speeds Canvas polling while the app is in use. Renders nothing. */
function ActivityHeartbeat() {
  useActivityHeartbeat();
  return null;
}

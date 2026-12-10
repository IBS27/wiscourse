import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useParams } from "@tanstack/react-router";
import { useIsMobile } from "@/lib/hooks";
import { onOpenSearch } from "@/lib/search-context";
import { isTyping } from "@/lib/utils";

const LazyCommandPaletteDialog = lazy(() =>
  import("./command-palette-dialog").then((m) => ({ default: m.CommandPaletteDialog })),
);

/** ⌘K, mounted once in the root route. Loads the palette chunk on first open. */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [scope, setScope] = useState<number | undefined>(undefined);
  const mobile = useIsMobile();

  const params = useParams({ strict: false });
  const routeCourseId = Number(params.courseId);

  const openWith = useCallback((courseCanvasId?: number) => {
    setScope(courseCanvasId);
    setMounted(true);
    setOpen(true);
  }, []);

  useEffect(() => onOpenSearch((s) => openWith(s.courseId)), [openWith]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();

      // ⌘K works while typing too — it is the way out of any input.
      if (key === "k" && (event.metaKey || event.ctrlKey) && !event.altKey) {
        event.preventDefault();
        if (open) setOpen(false);
        else openWith(undefined);
        return;
      }

      // "/" is the course-page shortcut, pre-scoped to the course you are on.
      if (
        key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        Number.isFinite(routeCourseId) &&
        !isTyping(event.target)
      ) {
        event.preventDefault();
        openWith(routeCourseId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, openWith, routeCourseId]);

  if (!mounted) return null;

  return (
    <Suspense fallback={null}>
      <LazyCommandPaletteDialog
        open={open}
        mobile={mobile}
        scope={scope}
        onOpenChange={setOpen}
        onScope={setScope}
      />
    </Suspense>
  );
}

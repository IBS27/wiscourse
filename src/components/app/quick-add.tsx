import { lazy, Suspense, useEffect, useMemo, type ReactNode } from "react";
import { useDraft } from "@/lib/drafts";
import { QuickAddContext } from "@/lib/quick-add-context";
import { isTyping } from "@/lib/utils";

const LazyQuickAddDialog = lazy(() =>
  import("./quick-add-dialog").then((m) => ({ default: m.QuickAddDialog })),
);

export function QuickAddProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useDraft("quick-add:open", false);
  const [, setValue] = useDraft("quick-add:text", "");
  const ctx = useMemo(
    () => ({
      // Tolerant of an event object: `onClick={quickAdd.open}` is a fine caller.
      open: (text?: unknown) => {
        setValue(typeof text === "string" ? text : "");
        setOpen(true);
      },
    }),
    [setValue, setOpen],
  );

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key.toLowerCase() === "n" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target)) {
        e.preventDefault();
        ctx.open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ctx]);

  return (
    <QuickAddContext.Provider value={ctx}>
      {children}
      {open && (
        <Suspense fallback={null}>
          <LazyQuickAddDialog open={open} onOpenChange={setOpen} />
        </Suspense>
      )}
    </QuickAddContext.Provider>
  );
}

import { useEffect } from "react";
import { api } from "../../../convex/_generated/api";
import { usePaginatedQuery, useQuery } from "@/lib/convex-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Palette } from "./palette";
import { cn } from "@/lib/utils";

export function CommandPaletteDialog({
  open,
  mobile,
  scope,
  onOpenChange,
  onScope,
}: {
  open: boolean;
  mobile: boolean;
  scope: number | undefined;
  onOpenChange: (open: boolean) => void;
  onScope: (scope: number | undefined) => void;
}) {
  // Keep search index subscribed once mounted (after first open) so reopening
  // ⌘K is instantaneous with zero pagination waterfall.
  const { results, status, loadMore } = usePaginatedQuery(
    api.search.index,
    {},
    { initialNumItems: 200 },
  );
  useEffect(() => {
    if (status === "CanLoadMore") loadMore(1000);
  }, [status, loadMore]);
  const index = status === "LoadingFirstPage" ? undefined : results;
  const recents = useQuery(api.seenState.recent, open ? { limit: 24 } : "skip");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          mobile
            ? "top-0 left-0 h-dvh w-full max-w-none translate-x-0 rounded-none border-0"
            : [
                "top-[14vh] rounded-xl border-line-2/70",
                "shadow-[0_24px_64px_-16px_rgba(16,17,20,0.28),0_2px_6px_rgba(16,17,20,0.05)]",
                "dark:border-line-2 dark:shadow-[0_24px_64px_-12px_rgba(0,0,0,0.75)]",
                scope === undefined ? "max-w-[660px]" : "max-w-[800px]",
              ],
        )}
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <DialogDescription className="sr-only">
          Search courses, assignments, pages, files and announcements, or run a quick action.
        </DialogDescription>
        {open && (
          <Palette
            mobile={mobile}
            scope={scope}
            index={index}
            recents={recents}
            onScope={onScope}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

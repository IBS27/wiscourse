import { startTransition, useCallback, useState, type ReactNode } from "react";

/** Rows a long list renders up front: a few screens' worth. */
const INITIAL_ROWS = 60;
/** Rows added each time the end of the rendered rows comes near. */
const STEP_ROWS = 120;

/** Without an observer nothing could ask for more rows, so everything renders. */
function firstLimit(): number {
  return typeof IntersectionObserver === "undefined" ? Infinity : INITIAL_ROWS;
}

/**
 * A long list renders its first rows and adds more as the reader scrolls
 * towards the end of them, instead of paying for thousands of rows on mount
 * and on every update.
 *
 * Render the first `limit` rows of `total`, then `sentinel` after the last of
 * them. `limit` only grows, so new data (a reconnect, a cached snapshot giving
 * way to the live result) never drops rows the reader has scrolled to. It
 * starts over when `resetKey` changes: a different filter is a different list.
 * `mustShow` is a row count that has to be rendered now, whatever the scroll
 * position — e.g. up to a deep-linked selection.
 */
export function useListWindow(
  total: number,
  { resetKey = "", mustShow = 0 }: { resetKey?: string; mustShow?: number } = {},
): { limit: number; sentinel: ReactNode } {
  const [state, setState] = useState(() => ({ limit: firstLimit(), resetKey, total }));
  const sameList = state.resetKey === resetKey;
  let limit = sameList ? state.limit : firstLimit();
  // New rows can land anywhere, the top included. A list that gains rows
  // widens by as many, so no row already rendered is pushed out. (Not from
  // empty: that is the first load, which starts from the top rows.)
  if (sameList && state.total > 0 && total > state.total) limit += total - state.total;
  if (mustShow > limit) limit = mustShow;
  if (limit !== state.limit || !sameList || total !== state.total) setState({ limit, resetKey, total });

  // A zero-height marker after the last rendered row. Its target reaches
  // 1200px back up over the rows (and takes no clicks), so more rows arrive
  // before the reader gets to the end, in the page's scroller or a nested one.
  // Keyed on `limit`: observing afresh after each step reports the target's
  // position again, so if the new rows still end near the viewport the next
  // step follows.
  const observe = useCallback(
    (target: HTMLDivElement | null) => {
      if (target === null) return;
      const observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // A transition: rendering the next rows must not hold up scrolling or typing.
        startTransition(() => {
          setState((current) =>
            current.limit === limit ? { ...current, limit: limit + STEP_ROWS } : current,
          );
        });
      });
      observer.observe(target);
      return () => observer.disconnect();
    },
    [limit],
  );

  return {
    limit,
    sentinel:
      limit < total ? (
        <div className="relative h-0" aria-hidden>
          <div ref={observe} className="pointer-events-none absolute inset-x-0 bottom-0 h-[1200px]" />
        </div>
      ) : null,
  };
}

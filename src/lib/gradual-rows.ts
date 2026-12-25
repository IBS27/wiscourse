import { startTransition, useEffect, useState } from "react";

/** Rows rendered on mount: a few screens' worth. */
const FIRST = 60;
/** Rows added in each later step. */
const STEP = 120;

/** Once every row is in, the list stays whole: from then on it is a plain list. */
function settle(limit: number, total: number): number {
  return total > 0 && limit >= total ? Infinity : limit;
}

/**
 * A long list paints its first rows at once and adds the rest by itself, a
 * step at a time while the browser is idle, until every row is rendered.
 * Returns how many of the `total` rows to render now.
 *
 * Rows are only ever added after the ones already there, so nothing on screen
 * moves, and the count never goes down: new results and filter changes carry
 * on from where it was. `mustShow` rows are rendered at once, e.g. down to a
 * deep-linked one.
 */
export function useGradualRows(total: number, mustShow = 0): number {
  const [state, setState] = useState(() => ({
    limit: settle(Math.max(FIRST, mustShow), total),
    total,
  }));
  let { limit } = state;
  // New rows can land above the ones already rendered. Making room for them
  // keeps every rendered row mounted. (Not from empty: that is the first load.)
  if (state.total > 0 && total > state.total) limit += total - state.total;
  limit = settle(Math.max(limit, mustShow), total);
  if (limit !== state.limit || total !== state.total) setState({ limit, total });

  const more = limit < total;
  useEffect(() => {
    if (!more) return;
    // A transition, so typing and clicking interrupt the rendering of a step.
    return whenIdle(() => {
      startTransition(() => {
        setState((now) => ({ ...now, limit: settle(now.limit + STEP, now.total) }));
      });
    });
  }, [more, limit]);

  return limit;
}

/** The first `limit` rows of a grouped list, as `rows` on each group they reach. */
export function firstRows<Row, Group extends { items: Row[] }>(
  groups: (Group & { items: Row[] })[],
  limit: number,
): (Group & { rows: Row[] })[] {
  const out: (Group & { rows: Row[] })[] = [];
  let left = limit;
  for (const group of groups) {
    if (left <= 0) break;
    const rows = left >= group.items.length ? group.items : group.items.slice(0, left);
    left -= rows.length;
    out.push({ ...group, rows });
  }
  return out;
}

/** Runs `step` once the browser is idle (Safari has no idle callback); returns a cancel. */
function whenIdle(step: () => void): () => void {
  if ("requestIdleCallback" in window) {
    const id = window.requestIdleCallback(step, { timeout: 500 });
    return () => window.cancelIdleCallback(id);
  }
  const id = setTimeout(step, 16);
  return () => clearTimeout(id);
}

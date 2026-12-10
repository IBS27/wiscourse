import { useEffect, useRef } from "react";

/**
 * Marks whichever edge of a sideways-scrolling row still has content past
 * it (`data-fade-start` / `data-fade-end`), so the caller can fade that edge
 * and a clipped tab reads as "scroll for more". It also sets, on the row's
 * parent, how far in from each edge the first partly hidden child reaches
 * (`--cover-start` / `--cover-end`), so an overlay that wide hides the
 * clipped child whole instead of cutting a label mid-word.
 */
export function useEdgeFade<T extends HTMLElement>(
  /** The overlays' resting widths: a child reaching under one counts as clipped. */
  inset = { start: 16, end: 32 },
) {
  const { start: leadInset, end: trailInset } = inset;
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    let frame: number | null = null;
    const update = () => {
      // Phase 1: all layout reads before any DOM mutations to avoid forced reflow.
      const max = el.scrollWidth - el.clientWidth;
      const scrollLeft = el.scrollLeft;
      const fadeStart = String(scrollLeft > 1);
      const fadeEnd = String(scrollLeft < max - 1);
      const row = el.getBoundingClientRect();
      const lead = row.left + leadInset;
      const trail = row.right - trailInset;
      let start = 0;
      let end = 0;
      const children = el.children;
      for (let i = 0; i < children.length; i++) {
        const box = children[i].getBoundingClientRect();
        if (box.left < lead - 1 && box.right > row.left) start = Math.max(start, box.right - row.left);
        if (box.right > trail + 1 && box.left < row.right) end = Math.max(end, row.right - box.left);
      }
      // Phase 2: DOM writes.
      if (el.dataset.fadeStart !== fadeStart) el.dataset.fadeStart = fadeStart;
      if (el.dataset.fadeEnd !== fadeEnd) el.dataset.fadeEnd = fadeEnd;
      // Past the child into the gap, so the cover's fade never touches it.
      el.parentElement?.style.setProperty("--cover-start", `${start && start + 14}px`);
      // The trailing edge lets the next tab peek under a short fade, so the
      // row reads as "more this way" instead of ending at a lone chevron.
      el.parentElement?.style.setProperty("--cover-end", `${end && Math.min(end + 14, 56)}px`);
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };
    update();
    el.addEventListener("scroll", schedule, { passive: true });
    // Children too: a badge arriving widens a tab without resizing the row.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      el.removeEventListener("scroll", schedule);
      observer?.disconnect();
    };
  }, [leadInset, trailInset]);
  return ref;
}

/**
 * Brings `child` fully into the row with the least scroll: past the leading
 * edge it lands on the row's padding, so it lines up with the page gutter;
 * past the trailing edge it stops just clear of the `trail` (the fade and
 * its chevron). Only the row scrolls, never the page.
 */
export function revealInRow(row: HTMLElement, child: HTMLElement, trail = 32) {
  if (row.scrollWidth <= row.clientWidth) return;
  const lead = parseFloat(getComputedStyle(row).paddingLeft) || 16;
  const rowBox = row.getBoundingClientRect();
  const box = child.getBoundingClientRect();
  if (box.left < rowBox.left + lead) row.scrollLeft += box.left - rowBox.left - lead;
  else if (box.right > rowBox.right - trail) row.scrollLeft += box.right - (rowBox.right - trail);
}

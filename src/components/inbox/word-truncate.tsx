import { memo, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

let canvas: HTMLCanvasElement | undefined;
let measureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCtx === undefined) {
    canvas ??= document.createElement("canvas");
    measureCtx = canvas.getContext("2d");
  }
  return measureCtx;
}

/** The longest whole-word prefix of `text` that fits `width` with a trailing "…". */
function fitWords(text: string, width: number, font: string): string {
  if (width <= 0) return text;
  const ctx = getMeasureCtx();
  if (!ctx) return text;
  ctx.font = font;
  if (ctx.measureText(text).width <= width) return text;
  const words = text.split(/\s+/);
  if (words.length <= 1) return text;
  const clip = (n: number) => `${words.slice(0, n).join(" ").replace(/[\s.,;:!?·–—-]+$/, "")}…`;
  let lo = 1;
  let hi = words.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(clip(mid)).width <= width) lo = mid;
    else hi = mid - 1;
  }
  return clip(lo);
}

// Single shared ResizeObserver + rAF batcher so 150 mounted InboxRows never
// create 150 observers or interleave synchronous layout reads with React writes.
interface Entry {
  text: string;
  apply: (value: string) => void;
}

const entries = new Map<HTMLElement, Entry>();
const dirty = new Set<HTMLElement>();
let sharedObserver: ResizeObserver | null | undefined;
let flushFrame: number | null = null;
let fontsHooked = false;

function scheduleFlush() {
  if (flushFrame !== null) return;
  flushFrame = requestAnimationFrame(() => {
    flushFrame = null;
    const batch = [...dirty];
    dirty.clear();
    // Phase 1: batch all DOM/style reads before any React state updates.
    const measurements: Array<{ apply: (v: string) => void; next: string }> = [];
    for (let i = 0; i < batch.length; i++) {
      const el = batch[i];
      const entry = entries.get(el);
      if (!entry) continue;
      const width = el.clientWidth;
      if (width <= 0) continue;
      const s = getComputedStyle(el);
      const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      measurements.push({ apply: entry.apply, next: fitWords(entry.text, width, font) });
    }
    // Phase 2: apply state updates after layout reads finish.
    for (let i = 0; i < measurements.length; i++) {
      measurements[i].apply(measurements[i].next);
    }
  });
}

function getObserver(): ResizeObserver | null {
  if (sharedObserver === undefined) {
    sharedObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((list) => {
            for (let i = 0; i < list.length; i++) {
              const target = list[i].target as HTMLElement;
              if (entries.has(target)) dirty.add(target);
            }
            if (dirty.size > 0) scheduleFlush();
          });
  }
  if (!fontsHooked && typeof document !== "undefined" && document.fonts?.ready) {
    fontsHooked = true;
    void document.fonts.ready.then(() => {
      for (const el of entries.keys()) dirty.add(el);
      if (dirty.size > 0) scheduleFlush();
    });
  }
  return sharedObserver;
}

/**
 * One line of text that, when it overflows, ends with "…" after a whole word
 * instead of mid-word. Takes the remaining width of its flex row; CSS
 * truncation stays as a fallback for a single overlong word.
 */
export const WordTruncate = memo(function WordTruncate({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    entries.set(el, { text, apply: setShown });
    dirty.add(el);
    const obs = getObserver();
    obs?.observe(el);
    scheduleFlush();
    return () => {
      entries.delete(el);
      dirty.delete(el);
      obs?.unobserve(el);
    };
  }, [text]);

  return (
    <span ref={ref} className={cn("min-w-0 flex-1 truncate", className)} title={shown === text ? undefined : text}>
      {shown}
    </span>
  );
});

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
function fitWords(text: string, width: number, font: string, fontSizePx: number): string {
  if (width <= 0) return text;
  // Fast-path: even if every char were as wide as `fontSizePx * 0.85`, text fits easily.
  if (text.length * fontSizePx * 0.85 <= width) return text;
  const ctx = getMeasureCtx();
  if (!ctx) return text;
  if (ctx.font !== font) ctx.font = font;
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
  lastShown: string | null;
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
    // Cache font lookup per className within the flush so 150 identical rows
    // only invoke getComputedStyle once instead of 150 times.
    const fontByClass = new Map<string, { font: string; sizePx: number }>();
    const measurements: Array<{ entry: Entry; next: string }> = [];
    for (let i = 0; i < batch.length; i++) {
      const el = batch[i];
      const entry = entries.get(el);
      if (!entry) continue;
      const width = el.clientWidth;
      let next: string;
      if (width <= 0) {
        next = entry.text;
      } else {
        const cls = el.className;
        let styleInfo = fontByClass.get(cls);
        if (styleInfo === undefined) {
          const s = getComputedStyle(el);
          styleInfo = {
            font: `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`,
            sizePx: parseFloat(s.fontSize) || 13,
          };
          fontByClass.set(cls, styleInfo);
        }
        next = fitWords(entry.text, width, styleInfo.font, styleInfo.sizePx);
      }
      if (next !== entry.lastShown) {
        entry.lastShown = next;
        measurements.push({ entry, next });
      }
    }
    // Phase 2: apply only changed state updates after layout reads finish.
    for (let i = 0; i < measurements.length; i++) {
      measurements[i].entry.apply(measurements[i].next);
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
    entries.set(el, { text, lastShown: null, apply: setShown });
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

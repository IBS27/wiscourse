import { useSyncExternalStore } from "react";

// ── Shared visibility-aware clocks ──────────────────────────────────────────
// Replaces per-component `setInterval` timers so every consumer at a given
// cadence shares one aligned timer that pauses while the tab is hidden.

interface ClockChannel {
  listeners: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  value: number;
}

const clocks = new Map<number, ClockChannel>();

function getClock(intervalMs: number): ClockChannel {
  let channel = clocks.get(intervalMs);
  if (channel === undefined) {
    channel = {
      listeners: new Set(),
      timer: undefined,
      value: Math.floor(Date.now() / intervalMs) * intervalMs,
    };
    clocks.set(intervalMs, channel);
  }
  return channel;
}

function tickClock(intervalMs: number, channel: ClockChannel) {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const next = Math.floor(Date.now() / intervalMs) * intervalMs;
  if (next !== channel.value) {
    channel.value = next;
    for (const listener of channel.listeners) listener();
  }
}

function subscribeClock(intervalMs: number, listener: () => void): () => void {
  const channel = getClock(intervalMs);
  channel.listeners.add(listener);
  if (channel.listeners.size === 1) {
    channel.value = Math.floor(Date.now() / intervalMs) * intervalMs;
    const arm = () => {
      const delay = intervalMs - (Date.now() % intervalMs);
      channel.timer = setTimeout(() => {
        tickClock(intervalMs, channel);
        if (channel.listeners.size > 0) arm();
      }, delay);
    };
    arm();
    const onResume = () => tickClock(intervalMs, channel);
    if (typeof window !== "undefined") window.addEventListener("focus", onResume);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onResume);
    (channel as ClockChannel & { cleanup?: () => void }).cleanup = () => {
      clearTimeout(channel.timer);
      channel.timer = undefined;
      if (typeof window !== "undefined") window.removeEventListener("focus", onResume);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onResume);
    };
  }
  return () => {
    channel.listeners.delete(listener);
    if (channel.listeners.size === 0) {
      const c = channel as ClockChannel & { cleanup?: () => void };
      c.cleanup?.();
      c.cleanup = undefined;
    }
  };
}

/** Shared visibility-aware clock rounded to `intervalMs` (0 disables ticking). */
export function useSharedClock(intervalMs = 60_000, active = true): number {
  const key = active ? intervalMs : 0;
  return useSyncExternalStore(
    (onStoreChange) => (key > 0 ? subscribeClock(key, onStoreChange) : () => {}),
    () => (key > 0 ? getClock(key).value : Date.now()),
    () => Date.now(),
  );
}

// ── Shared matchMedia store ─────────────────────────────────────────────────
// One MediaQueryList listener per distinct query across the entire app.

interface MediaChannel {
  mq: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

const mediaChannels = new Map<string, MediaChannel>();

function getMediaChannel(query: string): MediaChannel | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  let channel = mediaChannels.get(query);
  if (channel === undefined) {
    const mq = window.matchMedia(query);
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const listener of listeners) listener();
    };
    channel = { mq, listeners, onChange };
    mediaChannels.set(query, channel);
  }
  return channel;
}

export function useMediaQuery(query: string, fallback = false): boolean {
  return useSyncExternalStore(
    (listener) => {
      const channel = getMediaChannel(query);
      if (channel === null) return () => {};
      channel.listeners.add(listener);
      if (channel.listeners.size === 1) {
        channel.mq.addEventListener("change", channel.onChange);
      }
      return () => {
        channel.listeners.delete(listener);
        if (channel.listeners.size === 0) {
          channel.mq.removeEventListener("change", channel.onChange);
        }
      };
    },
    () => getMediaChannel(query)?.mq.matches ?? fallback,
    () => fallback,
  );
}

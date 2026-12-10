// Per-owner persistent stale-while-revalidate snapshot cache for instant
// 0ms data hydration on reload. Strictly scoped by Clerk `owner` (userId)
// and wiped on sign-out or account switch via `forgetQuerySnapshots`.

import { getFunctionName, type FunctionReference } from "convex/server";
import { convexToJson, type Value } from "convex/values";

const PREFIX = "wiscourse:qcache:v1:";
const VERSION = 1;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRY_CHARS = 150_000;
const MAX_TOTAL_CHARS = 512_000;
const FLUSH_DELAY_MS = 1200;

const ALLOWLIST = new Set([
  "courses:list",
  "todos:list",
  "inbox:feed",
  "sync:status",
  "prefs:get",
  "grades:index",
  "grades:summary",
  "grades:course",
  "meetings:list",
  "courses:hub",
  "courses:facts",
  "modules:listByCourse",
  "files:tree",
  "files:freshByCourses",
  "discussions:announcements",
  "assistant:threads",
]);

const STRIP_NOW_QUERIES = new Set(["todos:list", "inbox:feed"]);

interface StoredEntry {
  at: number;
  data: unknown;
}

interface StoredEnvelope {
  v: number;
  entries: Record<string, StoredEntry>;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function snapshotKeyFor(
  query: FunctionReference<"query">,
  args: Record<string, unknown>,
): string | null {
  const name = getFunctionName(query);
  if (!ALLOWLIST.has(name)) return null;
  if (STRIP_NOW_QUERIES.has(name) && "now" in args) {
    const { now: _omitted, ...rest } = args;
    void _omitted;
    return JSON.stringify([name, convexToJson(rest as Record<string, Value>)]);
  }
  return JSON.stringify([name, convexToJson(args as Record<string, Value>)]);
}

/**
 * Removes every cached query snapshot belonging to another user (or all
 * snapshots when `owner === null`). Mirrors `forgetKeptDrafts`.
 */
export function forgetQuerySnapshots(owner: string | null): void {
  const storage = getStorage();
  if (!storage) return;
  const keepKey = owner !== null ? `${PREFIX}${owner}` : null;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k !== null && k.startsWith(PREFIX) && k !== keepKey) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export class QuerySnapshotStore {
  private readonly storageKey: string;
  private readonly entries = new Map<string, StoredEntry>();
  private readonly serializedLen = new Map<string, number>();
  private dirty = false;
  private detached = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private idleHandle: number | null = null;
  private readonly onPageHide = () => this.flushNow();

  constructor(owner: string) {
    this.storageKey = `${PREFIX}${owner}`;
    this.hydrate();
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide);
    }
  }

  private hydrate(): void {
    const storage = getStorage();
    if (!storage) return;
    try {
      const raw = storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredEnvelope>;
      if (parsed.v !== VERSION || !parsed.entries || typeof parsed.entries !== "object") return;
      const cutoff = Date.now() - MAX_TTL_MS;
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (entry && typeof entry.at === "number" && entry.at >= cutoff && entry.data !== undefined) {
          this.entries.set(key, entry);
        }
      }
    } catch {
      /* ignore corrupt snapshot */
    }
  }

  get<T>(key: string): T | undefined {
    return this.entries.get(key)?.data as T | undefined;
  }

  set(key: string, data: unknown): void {
    if (this.detached || data === undefined) return;
    const prev = this.entries.get(key);
    if (prev !== undefined && prev.data === data) return;
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, { at: Date.now(), data });
    this.serializedLen.delete(key);
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.detached || this.flushTimer !== null || this.idleHandle !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.detached) return;
      if (typeof window !== "undefined" && "requestIdleCallback" in window) {
        this.idleHandle = window.requestIdleCallback(
          () => {
            this.idleHandle = null;
            this.flushNow();
          },
          { timeout: 2000 },
        );
      } else {
        this.flushNow();
      }
    }, FLUSH_DELAY_MS);
  }

  flushNow(): void {
    if (this.detached || !this.dirty) return;
    const storage = getStorage();
    if (!storage) return;
    this.dirty = false;

    const out: Record<string, StoredEntry> = {};
    let totalChars = 32;
    const cutoff = Date.now() - MAX_TTL_MS;
    // Iterate newest-first (Map insertion order reversed) to keep most-recent entries within budget.
    const list = [...this.entries.entries()];
    for (let i = list.length - 1; i >= 0; i--) {
      const [key, entry] = list[i];
      if (entry.at < cutoff) {
        this.entries.delete(key);
        continue;
      }
      let len = this.serializedLen.get(key);
      if (len === undefined) {
        try {
          len = JSON.stringify(entry).length + key.length + 6;
        } catch {
          continue;
        }
        this.serializedLen.set(key, len);
      }
      if (len > MAX_ENTRY_CHARS) continue;
      if (totalChars + len > MAX_TOTAL_CHARS) break;
      out[key] = entry;
      totalChars += len;
    }

    try {
      const envelope: StoredEnvelope = { v: VERSION, entries: out };
      storage.setItem(this.storageKey, JSON.stringify(envelope));
    } catch {
      /* ignore quota errors */
    }
  }

  dispose(): void {
    this.detached = true;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.idleHandle !== null && typeof window !== "undefined" && "cancelIdleCallback" in window) {
      window.cancelIdleCallback(this.idleHandle);
      this.idleHandle = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide);
    }
    this.entries.clear();
    this.serializedLen.clear();
  }
}

import type { FunctionReturnType } from "convex/server";
import type { api } from "../../convex/_generated/api";
import { matchCourse, type QuickAddCourse } from "./quickAdd";

export type SearchIndex = FunctionReturnType<typeof api.search.index>["page"];

type SearchRecord = SearchIndex[number];
export type SearchKind = SearchRecord["kind"];

export interface SearchItem extends Omit<SearchRecord, "folderPath"> {
  folderPath?: string;
  id: string;
  folded: string;
  at?: number;
}

export interface MatchRange {
  start: number;
  end: number;
}

interface Match {
  score: number;
  /** Character ranges of `title` to embolden, ascending and disjoint. */
  ranges: MatchRange[];
}

interface SearchHit {
  item: SearchItem;
  score: number;
  ranges: MatchRange[];
}

/** Case- and accent-insensitive, but length-preserving: ranges index the original. */
export function fold(s: string): string {
  const lower = s.toLowerCase();
  const base = lower.length === s.length ? lower : s;
  // Fast ASCII path: no combining diacritics to normalize or strip.
  let hasNonAscii = false;
  for (let i = 0; i < base.length; i++) {
    if (base.charCodeAt(i) >= 0x80) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) return base;
  const stripped = base.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return stripped.length === base.length ? stripped : base;
}

const WORD_BREAK_CHARS = new Set([
  " ", "\t", "\n", "\r", "-", "_", "/", ".", ":", ",", "·", "—", "–", "(", "[", "{",
]);
function isWordBreak(ch: string): boolean {
  return WORD_BREAK_CHARS.has(ch);
}

// Tiers are far enough apart that the per-match adjustments below can never
// promote one tier above another; within a tier, ties fall through to recency.
const EXACT = 5000;
const PREFIX = 4000;
const WORD = 3000;
const SUBSTRING = 2000;
const FUZZY = 1000;

/** One whitespace-free needle against one haystack; both already folded. */
function matchTerm(term: string, text: string): Match | null {
  const termLen = term.length;
  if (termLen === 0) return { score: 0, ranges: [] };
  if (text === term) return { score: EXACT, ranges: [range(0, text.length)] };
  if (text.startsWith(term)) return { score: PREFIX, ranges: [range(0, termLen)] };

  // Find the first occurrence; if it doesn't occur at all, jump straight to subsequence.
  let at = text.indexOf(term);
  if (at >= 0) {
    const firstAt = at;
    while (at >= 0) {
      if (at > 0 && isWordBreak(text[at - 1])) {
        return { score: WORD - Math.min(at, 100), ranges: [range(at, at + termLen)] };
      }
      at = text.indexOf(term, at + 1);
    }
    return { score: SUBSTRING - Math.min(firstAt, 100), ranges: [range(firstAt, firstAt + termLen)] };
  }

  return subsequence(term, text);
}

/** Characters in order but not adjacent: "mwsv" → "Multithreaded Web Server". */
function subsequence(term: string, text: string): Match | null {
  const termLen = term.length;
  let cursor = 0;
  let first = -1;
  let last = -1;
  const ranges: MatchRange[] = [];
  for (let i = 0; i < termLen; i++) {
    const at = text.indexOf(term[i], cursor);
    if (at < 0) return null;
    if (first < 0) first = at;
    last = at;
    const prev = ranges[ranges.length - 1];
    if (prev !== undefined && prev.end === at) prev.end = at + 1;
    else ranges.push({ start: at, end: at + 1 });
    cursor = at + 1;
  }
  const span = last - first + 1;
  // Tight, early runs beat characters scattered across a long title.
  const compact = Math.round((100 * termLen) / span);
  return {
    score: FUZZY + compact - Math.min(first, 100),
    ranges,
  };
}

function range(start: number, end: number): MatchRange {
  return { start, end };
}

function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: MatchRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** Both arguments already folded. Every word has to match; the weakest sets the tier. */
function matchFolded(query: string, text: string, preSplitTerms?: string[]): Match | null {
  if (query.length === 0) return { score: 0, ranges: [] };

  const whole = matchTerm(query, text);
  if (whole !== null && whole.score >= SUBSTRING) return whole;

  const terms = preSplitTerms ?? query.split(/\s+/).filter((t) => t.length > 0);
  if (terms.length < 2) return whole;

  let score = Infinity;
  const ranges: MatchRange[] = [];
  for (let i = 0; i < terms.length; i++) {
    const m = matchTerm(terms[i], text);
    if (m === null) return null;
    if (m.score < score) score = m.score;
    for (let j = 0; j < m.ranges.length; j++) ranges.push(m.ranges[j]);
  }
  const combined: Match = { score, ranges: mergeRanges(ranges) };
  return whole !== null && whole.score > combined.score ? whole : combined;
}

/** Highlight ranges for `query` in a display string other than the indexed title. */
export function matchRanges(query: string, text: string): MatchRange[] {
  return matchFolded(fold(query.trim()), fold(text))?.ranges ?? [];
}

export function keyOf(kind: SearchKind, id: string | number): string {
  return `${kind}:${id}`;
}

const searchItemCache = new WeakMap<SearchRecord, SearchItem>();

/** Add the fields used for client-side ranking to the paginated summaries. */
export function buildSearchItems(index: SearchIndex): SearchItem[] {
  const out = new Array<SearchItem>(index.length);
  for (let i = 0; i < index.length; i++) {
    const row = index[i];
    let item = searchItemCache.get(row);
    if (item === undefined) {
      item = {
        ...row,
        id: keyOf(row.kind, row.canvasId),
        folded: fold(row.title),
        at: row.updatedAt ?? row.postedAt,
      };
      searchItemCache.set(row, item);
    }
    out[i] = item;
  }
  return out;
}

/**
 * How "current" an item is, higher first. An assignment's only timestamp runs
 * into the future, so it is folded around `now`: nearest to today wins.
 */
function recencyOf(item: SearchItem, now: number): number {
  if (item.kind === "assignment") {
    return item.dueAt === undefined ? 0 : now - Math.abs(now - item.dueAt);
  }
  return item.at ?? 0;
}

function compareTitles(a: SearchItem, b: SearchItem): number {
  if (a.folded < b.folded) return -1;
  if (a.folded > b.folded) return 1;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
}

/** Rank, drop the misses, order by score then recency. Empty query keeps everything. */
export function rankItems(items: SearchItem[], query: string, now: number): SearchHit[] {
  const q = fold(query.trim());
  if (q.length === 0) {
    const decorated = items.map((item) => ({ item, recency: recencyOf(item, now) }));
    decorated.sort((a, b) => b.recency - a.recency || compareTitles(a.item, b.item));
    return decorated.map(({ item }) => ({ item, score: 0, ranges: [] }));
  }

  const terms = q.includes(" ") ? q.split(/\s+/).filter((t) => t.length > 0) : [q];
  const decorated: Array<{ hit: SearchHit; recency: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const m = matchFolded(q, item.folded, terms);
    if (m === null) continue;
    decorated.push({
      hit: { item, score: m.score, ranges: m.ranges },
      recency: recencyOf(item, now),
    });
  }
  decorated.sort(
    (a, b) =>
      b.hit.score - a.hit.score ||
      b.recency - a.recency ||
      compareTitles(a.hit.item, b.hit.item),
  );
  return decorated.map((d) => d.hit);
}

interface ScopedQuery {
  /** The query with a resolved `#code` removed. */
  query: string;
  courseCanvasId?: number;
}

/** The first `#tag` that resolves to a course scopes the palette and drops out. */
export function parseScopedQuery(raw: string, courses: QuickAddCourse[]): ScopedQuery {
  const words = raw.split(/\s+/).filter((w) => w.length > 0);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word.startsWith("#") || word.length < 2) continue;
    // A tag still being typed (`#c`) only scopes on an exact code/nickname
    // match; once a space follows it, prefix matching kicks in.
    const complete = i < words.length - 1 || /\s$/.test(raw);
    const course = matchCourse(word.slice(1), courses, { exact: !complete });
    if (course === undefined) continue;
    return {
      query: [...words.slice(0, i), ...words.slice(i + 1)].join(" "),
      courseCanvasId: course.canvasId,
    };
  }
  return { query: raw };
}

export type TypeFilter = "all" | "assignment" | "page" | "file" | "announcement" | "course";

export const TYPE_FILTERS: { id: TypeFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "assignment", label: "Assignments" },
  { id: "page", label: "Pages" },
  { id: "file", label: "Files" },
  { id: "announcement", label: "Announcements" },
  { id: "course", label: "Courses" },
];

export function filterByType(items: SearchItem[], filter: TypeFilter): SearchItem[] {
  if (filter === "all") return items;
  return items.filter((item) => item.kind === filter);
}

export type GroupId =
  | "assignments"
  | "pagesFiles"
  | "pages"
  | "files"
  | "announcements"
  | "modules"
  | "courses";

const GROUP_OF: Record<SearchKind, GroupId> = {
  assignment: "assignments",
  page: "pagesFiles",
  file: "pagesFiles",
  announcement: "announcements",
  module: "modules",
  course: "courses",
};

/** Pages and files split apart once a course scope makes the extra header worth its line. */
const SPLIT_GROUP_OF: Partial<Record<SearchKind, GroupId>> = { page: "pages", file: "files" };

/** Insertion order is render order. */
const GROUP_LABEL: Record<GroupId, string> = {
  assignments: "Assignments",
  pagesFiles: "Pages and files",
  pages: "Pages",
  files: "Files",
  announcements: "Announcements",
  modules: "Modules",
  courses: "Courses",
};

interface SearchGroup {
  id: GroupId;
  label: string;
  hits: SearchHit[];
}

/** Groups render in a fixed order and only when non-empty. */
export function groupHits(hits: SearchHit[], splitPagesFiles: boolean): SearchGroup[] {
  const buckets = new Map<GroupId, SearchHit[]>();
  for (const hit of hits) {
    const id =
      (splitPagesFiles ? SPLIT_GROUP_OF[hit.item.kind] : undefined) ?? GROUP_OF[hit.item.kind];
    const bucket = buckets.get(id);
    if (bucket === undefined) buckets.set(id, [hit]);
    else bucket.push(hit);
  }
  return (Object.keys(GROUP_LABEL) as GroupId[])
    .map((id) => ({ id, label: GROUP_LABEL[id], hits: buckets.get(id) ?? [] }))
    .filter((group) => group.hits.length > 0);
}

type ActionId = "new-task" | "sync" | "theme";

/** One selectable line. The palette flattens its sections into these. */
export type Entry =
  | {
      id: string;
      type: "result";
      item: SearchItem;
      ranges: MatchRange[];
      /** "seen at" for a Recent row, rendered on the right. */
      ago?: number;
      kbd?: string;
    }
  | { id: string; type: "action"; action: ActionId; label: string; note?: string; kbd?: string }
  | { id: string; type: "showAll"; group: GroupId; label: string };

export interface EntrySection {
  id: string;
  label: string;
  entries: Entry[];
}

/** DOM id for a row; entry ids carry colons, `aria-activedescendant` cannot. */
export function rowDomId(entryId: string): string {
  return `ck-${entryId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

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

const WORD_BREAK_LUT = new Uint8Array(128);
for (const ch of [" ", "\t", "\n", "\r", "-", "_", "/", ".", ":", ",", "(", "[", "{"]) {
  WORD_BREAK_LUT[ch.charCodeAt(0)] = 1;
}
function isWordBreakCode(code: number): boolean {
  if (code < 128) return WORD_BREAK_LUT[code] === 1;
  return code === 0x00b7 || code === 0x2013 || code === 0x2014;
}

// Tiers are far enough apart that the per-match adjustments below can never
// promote one tier above another; within a tier, ties fall through to recency.
const EXACT = 5000;
const PREFIX = 4000;
const WORD = 3000;
const SUBSTRING = 2000;
const FUZZY = 1000;

const SUBSEQ_POS = new Int32Array(256);

/** Contiguous match only (exact, prefix, word-boundary, or substring). */
function matchContiguous(term: string, text: string): Match | null {
  const termLen = term.length;
  if (termLen === 0) return { score: 0, ranges: [] };
  if (text.length === termLen && text === term) return { score: EXACT, ranges: [{ start: 0, end: termLen }] };
  if (text.startsWith(term)) return { score: PREFIX, ranges: [{ start: 0, end: termLen }] };

  let at = text.indexOf(term);
  if (at < 0) return null;
  const firstAt = at;
  while (at >= 0) {
    if (at > 0 && isWordBreakCode(text.charCodeAt(at - 1))) {
      return { score: WORD - (at < 100 ? at : 100), ranges: [{ start: at, end: at + termLen }] };
    }
    at = text.indexOf(term, at + 1);
  }
  return { score: SUBSTRING - (firstAt < 100 ? firstAt : 100), ranges: [{ start: firstAt, end: firstAt + termLen }] };
}

/** Characters in order but not adjacent: "mwsv" → "Multithreaded Web Server". Zero-alloc on misses. */
function subsequence(term: string, text: string): Match | null {
  const termLen = term.length;
  if (termLen === 0) return { score: 0, ranges: [] };
  const buf = termLen <= SUBSEQ_POS.length ? SUBSEQ_POS : new Int32Array(termLen);
  let cursor = 0;
  for (let i = 0; i < termLen; i++) {
    const at = text.indexOf(term[i], cursor);
    if (at < 0) return null;
    buf[i] = at;
    cursor = at + 1;
  }
  const first = buf[0];
  const last = buf[termLen - 1];
  const ranges: MatchRange[] = [];
  let runStart = first;
  let runEnd = first + 1;
  for (let i = 1; i < termLen; i++) {
    const at = buf[i];
    if (at === runEnd) {
      runEnd = at + 1;
    } else {
      ranges.push({ start: runStart, end: runEnd });
      runStart = at;
      runEnd = at + 1;
    }
  }
  ranges.push({ start: runStart, end: runEnd });
  const span = last - first + 1;
  const compact = Math.round((100 * termLen) / span);
  return {
    score: FUZZY + compact - (first < 100 ? first : 100),
    ranges,
  };
}

/** One whitespace-free needle against one haystack; both already folded. */
function matchTerm(term: string, text: string): Match | null {
  return matchContiguous(term, text) ?? subsequence(term, text);
}

function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start);
  const out: MatchRange[] = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const r = ranges[i];
    const last = out[out.length - 1];
    if (r.start <= last.end) {
      if (r.end > last.end) last.end = r.end;
    } else {
      out.push(r);
    }
  }
  return out;
}

/** Both arguments already folded. Every word has to match; the weakest sets the tier. */
function matchFolded(query: string, text: string, preSplitTerms?: string[]): Match | null {
  if (query.length === 0) return { score: 0, ranges: [] };

  const terms = preSplitTerms ?? query.split(/\s+/).filter((t) => t.length > 0);
  const contig = matchContiguous(query, text);
  if (terms.length < 2) return contig ?? subsequence(query, text);
  if (contig !== null && contig.score >= PREFIX) return contig;

  let score = Infinity;
  const ranges: MatchRange[] = [];
  for (let i = 0; i < terms.length; i++) {
    const m = matchTerm(terms[i], text);
    if (m === null) return contig;
    if (m.score < score) score = m.score;
    for (let j = 0; j < m.ranges.length; j++) ranges.push(m.ranges[j]);
  }
  const combined: Match = { score, ranges: mergeRanges(ranges) };
  if (contig !== null) {
    return contig.score >= combined.score ? contig : combined;
  }
  // Whole-query fuzzy score is at most FUZZY + 100 = 1100, so it can only beat
  // `combined` if at least one term also fell back to FUZZY (< SUBSTRING).
  if (score < SUBSTRING) {
    const whole = subsequence(query, text);
    if (whole !== null && whole.score > combined.score) return whole;
  }
  return combined;
}

/** Highlight ranges for `query` in a display string other than the indexed title. */
export function matchRanges(query: string, text: string): MatchRange[] {
  return matchFolded(fold(query.trim()), fold(text))?.ranges ?? [];
}

export function keyOf(kind: SearchKind, id: string | number): string {
  return `${kind}:${id}`;
}

const searchItemCache = new WeakMap<SearchRecord, SearchItem>();
const searchArrayCache = new WeakMap<SearchIndex, SearchItem[]>();

/** Add the fields used for client-side ranking to the paginated summaries. */
export function buildSearchItems(index: SearchIndex): SearchItem[] {
  const cachedArr = searchArrayCache.get(index);
  if (cachedArr !== undefined) return cachedArr;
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
  searchArrayCache.set(index, out);
  return out;
}

interface CompiledSearchIndex {
  len: number;
  folded: string[];
  alphaMasks: Uint32Array;
  digitMasks: Uint32Array;
  titleRank: Int32Array;
  postings: number[][]; // 0..25 = 'a'..'z', 26..35 = '0'..'9'
}

const compiledIndexCache = new WeakMap<SearchItem[], CompiledSearchIndex>();

function getCompiledIndex(items: SearchItem[]): CompiledSearchIndex {
  const existing = compiledIndexCache.get(items);
  if (existing !== undefined && existing.len === items.length) return existing;

  const len = items.length;
  const folded = new Array<string>(len);
  const alphaMasks = new Uint32Array(len);
  const digitMasks = new Uint32Array(len);
  const postings: number[][] = Array.from({ length: 36 }, () => []);
  const order = new Array<number>(len);

  for (let i = 0; i < len; i++) {
    order[i] = i;
    const text = items[i].folded;
    folded[i] = text;
    let am = 0;
    let dm = 0;
    for (let j = 0; j < text.length; j++) {
      const c = text.charCodeAt(j);
      if (c >= 97 && c <= 122) {
        const bit = 1 << (c - 97);
        if ((am & bit) === 0) {
          am |= bit;
          postings[c - 97].push(i);
        }
      } else if (c >= 48 && c <= 57) {
        const bit = 1 << (c - 48);
        if ((dm & bit) === 0) {
          dm |= bit;
          postings[26 + (c - 48)].push(i);
        }
      }
    }
    alphaMasks[i] = am;
    digitMasks[i] = dm;
  }

  // Precompute dense integer title order so sorting tie-breaks with 1 subtraction.
  order.sort((a, b) => compareTitles(items[a], items[b]));
  const titleRank = new Int32Array(len);
  for (let r = 0; r < len; r++) titleRank[order[r]] = r;

  const compiled: CompiledSearchIndex = { len, folded, alphaMasks, digitMasks, titleRank, postings };
  compiledIndexCache.set(items, compiled);
  return compiled;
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
  const idx = getCompiledIndex(items);
  const titleRank = idx.titleRank;

  if (q.length === 0) {
    const n = items.length;
    const indices = new Array<number>(n);
    const recencies = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      indices[i] = i;
      recencies[i] = recencyOf(items[i], now);
    }
    indices.sort((a, b) => recencies[b] - recencies[a] || titleRank[a] - titleRank[b]);
    const out = new Array<SearchHit>(n);
    for (let i = 0; i < n; i++) out[i] = { item: items[indices[i]], score: 0, ranges: [] };
    return out;
  }

  let qAlpha = 0;
  let qDigit = 0;
  let bestBucket = -1;
  let bestBucketLen = Infinity;

  for (let i = 0; i < q.length; i++) {
    const c = q.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      const b = c - 97;
      const bit = 1 << b;
      if ((qAlpha & bit) === 0) {
        qAlpha |= bit;
        const bl = idx.postings[b].length;
        if (bl < bestBucketLen) {
          bestBucketLen = bl;
          bestBucket = b;
        }
      }
    } else if (c >= 48 && c <= 57) {
      const b = 26 + (c - 48);
      const bit = 1 << (c - 48);
      if ((qDigit & bit) === 0) {
        qDigit |= bit;
        const bl = idx.postings[b].length;
        if (bl < bestBucketLen) {
          bestBucketLen = bl;
          bestBucket = b;
        }
      }
    }
  }

  if (bestBucketLen === 0) return [];

  const terms = q.includes(" ") ? q.split(/\s+/).filter((t) => t.length > 0) : [q];
  const hitIndices: number[] = [];
  const hitScores: number[] = [];
  const hitRecencies: number[] = [];
  const hitRanges: MatchRange[][] = [];
  const alphaMasks = idx.alphaMasks;
  const digitMasks = idx.digitMasks;
  const folded = idx.folded;

  if (bestBucket >= 0) {
    const list = idx.postings[bestBucket];
    for (let i = 0; i < list.length; i++) {
      const k = list[i];
      if ((alphaMasks[k] & qAlpha) !== qAlpha || (digitMasks[k] & qDigit) !== qDigit) continue;
      const m = matchFolded(q, folded[k], terms);
      if (m === null) continue;
      hitIndices.push(k);
      hitScores.push(m.score);
      hitRecencies.push(recencyOf(items[k], now));
      hitRanges.push(m.ranges);
    }
  } else {
    for (let k = 0; k < items.length; k++) {
      const m = matchFolded(q, folded[k], terms);
      if (m === null) continue;
      hitIndices.push(k);
      hitScores.push(m.score);
      hitRecencies.push(recencyOf(items[k], now));
      hitRanges.push(m.ranges);
    }
  }

  const hLen = hitIndices.length;
  const order = new Array<number>(hLen);
  for (let i = 0; i < hLen; i++) order[i] = i;
  order.sort(
    (a, b) =>
      hitScores[b] - hitScores[a] ||
      hitRecencies[b] - hitRecencies[a] ||
      titleRank[hitIndices[a]] - titleRank[hitIndices[b]],
  );
  const out = new Array<SearchHit>(hLen);
  for (let i = 0; i < hLen; i++) {
    const j = order[i];
    out[i] = { item: items[hitIndices[j]], score: hitScores[j], ranges: hitRanges[j] };
  }
  return out;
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

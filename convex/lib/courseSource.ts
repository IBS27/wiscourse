import { hashContent } from "./courseMap";

export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** Files whose text is extracted right after a full sync, not only on demand. */
export const SYLLABUS_FILE = /syllabus/i;

const SKIP_CONTAINER_TAGS = new Set(["iframe", "form"]);
const CELL_TAGS = new Set(["td", "th"]);
const BLOCK_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "section"]);
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ndash: "–",
  mdash: "—",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;

function decodeHtmlText(text: string): string {
  if (text.indexOf("&") === -1) return text;
  return text.replace(ENTITY_RE, (full, body: string) => {
    if (body.charCodeAt(0) === 35) {
      const code =
        body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    return HTML_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function findTagEnd(html: string, from: number): number {
  const len = html.length;
  let quote = 0;
  for (let i = from; i < len; i++) {
    const c = html.charCodeAt(i);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      quote = c;
    } else if (c === 62) {
      return i;
    }
  }
  return -1;
}

function extractHref(html: string, start: number, end: number): string | undefined {
  let i = start;
  while (i < end) {
    // Skip whitespace
    while (i < end && html.charCodeAt(i) <= 32) i++;
    if (i >= end) break;
    const nameStart = i;
    while (i < end) {
      const c = html.charCodeAt(i);
      if (c <= 32 || c === 61 || c === 47) break;
      i++;
    }
    const nameLen = i - nameStart;
    while (i < end && html.charCodeAt(i) <= 32) i++;
    let valStart = i;
    let valEnd = i;
    if (i < end && html.charCodeAt(i) === 61) {
      i++;
      while (i < end && html.charCodeAt(i) <= 32) i++;
      if (i < end) {
        const q = html.charCodeAt(i);
        if (q === 34 || q === 39) {
          i++;
          valStart = i;
          const close = html.indexOf(q === 34 ? '"' : "'", i);
          valEnd = close !== -1 && close < end ? close : end;
          i = valEnd + 1;
        } else {
          valStart = i;
          while (i < end && html.charCodeAt(i) > 32) i++;
          valEnd = i;
        }
      }
    }
    if (
      nameLen === 4 &&
      (html.charCodeAt(nameStart) | 32) === 104 &&
      (html.charCodeAt(nameStart + 1) | 32) === 114 &&
      (html.charCodeAt(nameStart + 2) | 32) === 101 &&
      (html.charCodeAt(nameStart + 3) | 32) === 102
    ) {
      return decodeHtmlText(html.slice(valStart, valEnd));
    }
  }
  return undefined;
}

function formatCanvasRef(href: string, coursePrefix: string): string | undefined {
  let pathStart = -1;
  if (href.startsWith(coursePrefix)) {
    pathStart = coursePrefix.length;
  } else if (href.startsWith("https://")) {
    const slash = href.indexOf("/", 8);
    if (slash !== -1 && href.startsWith(coursePrefix, slash)) {
      pathStart = slash + coursePrefix.length;
    }
  }
  if (pathStart === -1) return undefined;
  let kind: string;
  let slugStart: number;
  if (href.startsWith("pages/", pathStart)) {
    kind = "page";
    slugStart = pathStart + 6;
  } else if (href.startsWith("files/", pathStart)) {
    kind = "file";
    slugStart = pathStart + 6;
  } else if (href.startsWith("assignments/", pathStart)) {
    kind = "assignment";
    slugStart = pathStart + 12;
  } else {
    return undefined;
  }
  let slugEnd = slugStart;
  while (slugEnd < href.length) {
    const c = href.charCodeAt(slugEnd);
    if (c === 47 || c === 63 || c === 35) break;
    slugEnd++;
  }
  if (slugEnd === slugStart) return undefined;
  return ` [${kind}:${href.slice(slugStart, slugEnd)}]`;
}

/** Text retains table boundaries, headings, and safe Canvas resource references. */
export function courseText(html: string, courseId: number): string {
  const len = html.length;
  if (len === 0) return "";
  const coursePrefix = `/courses/${courseId}/`;
  const parts: string[] = [];
  const anchorSuffixes: Array<string | undefined> = [];
  let skipDepth = 0;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (skipDepth === 0 && i < len) parts.push(decodeHtmlText(html.slice(i)));
      break;
    }
    if (skipDepth === 0 && lt > i) {
      parts.push(decodeHtmlText(html.slice(i, lt)));
    }
    // Comments <!-- ... -->
    if (
      lt + 3 < len &&
      html.charCodeAt(lt + 1) === 33 &&
      html.charCodeAt(lt + 2) === 45 &&
      html.charCodeAt(lt + 3) === 45
    ) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) {
      if (skipDepth === 0) parts.push(decodeHtmlText(html.slice(lt)));
      break;
    }
    let p = lt + 1;
    const closing = p < gt && html.charCodeAt(p) === 47;
    if (closing) p++;
    const nameStart = p;
    while (p < gt) {
      const ch = html.charCodeAt(p);
      if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57)) p++;
      else break;
    }
    if (p === nameStart) {
      i = gt + 1;
      continue;
    }
    const tag = html.slice(nameStart, p).toLowerCase();

    if (!closing && (tag === "script" || tag === "style")) {
      const closeNeedle = `</${tag}`;
      const lowerRest = html.slice(gt + 1).toLowerCase();
      const rel = lowerRest.indexOf(closeNeedle);
      if (rel === -1) break;
      const closeGt = html.indexOf(">", gt + 1 + rel + closeNeedle.length);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }

    if (SKIP_CONTAINER_TAGS.has(tag)) {
      if (!closing) skipDepth++;
      else if (skipDepth > 0) skipDepth--;
      i = gt + 1;
      continue;
    }

    if (skipDepth === 0) {
      if (tag === "a") {
        if (!closing) {
          const href = extractHref(html, p, gt);
          anchorSuffixes.push(href ? formatCanvasRef(href, coursePrefix) : undefined);
        } else {
          const suffix = anchorSuffixes.pop();
          if (suffix !== undefined) parts.push(suffix);
        }
      } else if (tag === "br") {
        parts.push("\n");
      } else if (closing && CELL_TAGS.has(tag)) {
        parts.push(" | ");
      } else if (closing && BLOCK_TAGS.has(tag)) {
        parts.push("\n");
      }
    }

    i = gt + 1;
  }

  return parts
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n/g, "\n")
    .trim();
}

const relevantFields: Record<string, string[]> = {
  courses: [
    "name",
    "courseCode",
    "startAt",
    "endAt",
    "termStartAt",
    "termEndAt",
    "defaultView",
    "syllabusBody",
    "enrollmentState",
  ],
  pages: [
    "title",
    "url",
    "body",
    "isFrontPage",
    "contentUnavailable",
    "lockedForUser",
    "published",
  ],
  modules: ["name", "position", "state", "published"],
  moduleItems: [
    "title",
    "moduleCanvasId",
    "position",
    "indent",
    "type",
    "contentCanvasId",
    "pageUrl",
    "externalUrl",
    "published",
  ],
  files: [
    "displayName",
    "filename",
    "folderCanvasId",
    "contentType",
    "size",
    "updatedAt",
    "modifiedAt",
    "lockedForUser",
    "hidden",
  ],
  assignments: ["name", "description", "dueAt", "lockedForUser"],
};

function sourceValue(table: string, record: Record<string, unknown>, key: string) {
  if (table === "modules" && key === "state") return record[key] === "locked";
  const value = record[key];
  // Match JSON's treatment of missing values and non-finite numbers.
  return typeof value === "number" && !Number.isFinite(value) ? null : (value ?? null);
}

/** These fields are all scalars; comparing them avoids hashing HTML on every sync. */
export function sourceChanged(table: string, before: object | null, after: object): boolean {
  const fields = relevantFields[table];
  if (!fields) return false;
  if (before === null) return true;
  const previous = before as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  return fields.some((key) => sourceValue(table, previous, key) !== sourceValue(table, next, key));
}

export function sourceFingerprint(
  table: string,
  row: object,
): string | undefined {
  const fields = relevantFields[table];
  if (!fields) return undefined;
  const record = row as Record<string, unknown>;
  return hashContent(
    fields.map((key) => [
      key,
      sourceValue(table, record, key),
    ]),
  );
}

import { Parser } from "htmlparser2";
import { hashContent } from "./courseMap";

export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** Files whose text is extracted right after a full sync, not only on demand. */
export const SYLLABUS_FILE = /syllabus/i;

const SKIP_TAGS = new Set(["script", "style", "iframe", "form", "input", "img"]);
const CELL_TAGS = new Set(["td", "th"]);
const BLOCK_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "br", "section"]);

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

/**
 * Text retains table boundaries, headings, and safe Canvas resource references.
 * Uses htmlparser2's streaming Parser (full HTML5 entity decoding + implicit
 * tag-closing semantics) without allocating a DOM tree.
 */
export function courseText(html: string, courseId: number): string {
  if (html.length === 0) return "";
  const coursePrefix = `/courses/${courseId}/`;
  const parts: string[] = [];
  const anchorSuffixes: Array<string | undefined> = [];
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (SKIP_TAGS.has(name)) {
          skipDepth++;
          return;
        }
        if (skipDepth === 0 && name === "a") {
          const href = attribs.href;
          anchorSuffixes.push(href ? formatCanvasRef(href, coursePrefix) : undefined);
        }
      },
      ontext(data) {
        if (skipDepth === 0) parts.push(data);
      },
      onclosetag(name) {
        if (SKIP_TAGS.has(name)) {
          if (skipDepth > 0) skipDepth--;
          return;
        }
        if (skipDepth !== 0) return;
        if (name === "a") {
          const suffix = anchorSuffixes.pop();
          if (suffix !== undefined) parts.push(suffix);
        } else if (CELL_TAGS.has(name)) {
          parts.push(" | ");
        } else if (BLOCK_TAGS.has(name)) {
          parts.push("\n");
        }
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();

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

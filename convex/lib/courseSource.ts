import { parseDocument } from "htmlparser2";
import { hashContent } from "./courseMap";

export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** Files whose text is extracted right after a full sync, not only on demand. */
export const SYLLABUS_FILE = /syllabus/i;

const SKIP_TAGS = new Set(["script", "style", "iframe", "form", "input", "img"]);
const CELL_TAGS = new Set(["td", "th"]);
const BLOCK_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "br", "section"]);

/** Text retains table boundaries, headings, and safe Canvas resource references. */
export function courseText(html: string, courseId: number): string {
  const document = parseDocument(html);
  const linkRe = new RegExp(
    `^(?:https://[^/]+)?/courses/${courseId}/(pages|files|assignments)/([^/?#]+)`,
  );
  const walk = (node: (typeof document.children)[number]): string => {
    if (node.type === "text") return node.data;
    if (!("attribs" in node))
      return "children" in node ? node.children.map(walk).join("") : "";
    const tag = node.name;
    if (SKIP_TAGS.has(tag)) return "";
    let text = "";
    const children = node.children;
    for (let i = 0; i < children.length; i++) text += walk(children[i]);
    if (tag === "a") {
      const href = node.attribs.href;
      if (href) {
        const match = linkRe.exec(href);
        if (match) {
          return `${text} [${match[1] === "pages" ? "page" : match[1] === "files" ? "file" : "assignment"}:${match[2]}]`;
        }
      }
      return text;
    }
    if (CELL_TAGS.has(tag)) return `${text} | `;
    if (BLOCK_TAGS.has(tag)) return `${text}\n`;
    return text;
  };
  let out = "";
  for (let i = 0; i < document.children.length; i++) out += walk(document.children[i]);
  return out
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

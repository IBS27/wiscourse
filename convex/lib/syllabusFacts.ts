export interface SyllabusFacts {
  meets?: string;
  location?: string;
  officeHours?: string;
  textbook?: string;
}

const MEETING_PATTERN =
  /\b(?:MWF|TTh|TR|MW|Th|Tu|M|T|W|R|F)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*[–—-]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i;

const MEETS_LABEL = /^(?:meets|meeting\s+times?|class\s+times?|lectures?)\b/i;
const LOCATION_LABEL = /^(?:location|classroom|room)\b/i;
const OFFICE_HOURS_LABEL = /^office\s+hours?\b/i;
const TEXTBOOK_LABEL = /^(?:(?:required\s+)?textbooks?|required\s+(?:texts?|readings?))\b/i;
const LABEL_SEP = /^\s*[:–—-]\s*/;
const MULTI_WS = /\s{2,}|[\t\r\n]/;
const ENTITY_RE = /&([a-z]+);/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  nbsp: " ",
  quot: '"',
  lt: "<",
  gt: ">",
  apos: "'",
  rsquo: "’",
  ndash: "–",
  mdash: "—",
};

function cleanLine(raw: string): string {
  const decoded =
    raw.indexOf("&") === -1
      ? raw
      : raw.replace(ENTITY_RE, (entity, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? entity);
  const trimmed = decoded.trim();
  if (trimmed.length === 0) return "";
  return MULTI_WS.test(trimmed) ? trimmed.replace(/\s+/g, " ") : trimmed;
}

function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0x00a0 ||
    c === 0xfeff ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function hasDigit(s: string): boolean {
  for (let k = 0; k < s.length; k++) {
    const ch = s.charCodeAt(k);
    if (ch >= 48 && ch <= 57) return true;
  }
  return false;
}

/** Zero-allocation check for HTML tags that terminate a logical line. */
function isBlockBreakTag(html: string, start: number, end: number, closing: boolean): boolean {
  const len = end - start;
  if (len < 1 || len > 7) return false;
  const c0 = html.charCodeAt(start) | 32;
  if (len === 1) return closing && c0 === 112; // </p>
  const c1 = html.charCodeAt(start + 1) | 32;
  if (len === 2) {
    if (c0 === 98 && c1 === 114) return true; // <br> / </br>
    if (c0 === 108 && c1 === 105) return true; // <li> / </li>
    if (!closing) return false;
    if (c0 === 116 && c1 === 114) return true; // </tr>
    if (c0 === 104 && c1 >= 49 && c1 <= 54) return true; // </h1>..</h6>
    return false;
  }
  if (!closing) return false;
  if (len === 3) {
    return c0 === 100 && c1 === 105 && (html.charCodeAt(start + 2) | 32) === 118; // </div>
  }
  if (len === 5) {
    return (
      c0 === 116 &&
      c1 === 97 &&
      (html.charCodeAt(start + 2) | 32) === 98 &&
      (html.charCodeAt(start + 3) | 32) === 108 &&
      (html.charCodeAt(start + 4) | 32) === 101
    ); // </table>
  }
  if (len === 7) {
    const sub = html.slice(start, end).toLowerCase();
    return sub === "section" || sub === "article";
  }
  return false;
}

function isScriptOrStyle(html: string, start: number, end: number): "script" | "style" | null {
  const len = end - start;
  if (len !== 5 && len !== 6) return null;
  if ((html.charCodeAt(start) | 32) !== 115) return null;
  const tag = html.slice(start, end).toLowerCase();
  return tag === "script" || tag === "style" ? tag : null;
}

/** Extract a few common facts from syllabus HTML. */
export function parseSyllabusFacts(syllabusBody: string | undefined): SyllabusFacts {
  if (!syllabusBody) return {};

  let patternMeets: string | undefined;
  let labeledMeets: string | undefined;
  let location: string | undefined;
  let officeHours: string | undefined;
  let textbook: string | undefined;

  let pendingMeets = false;
  let pendingLocation = false;
  let pendingOfficeHours = false;
  let pendingTextbook = false;
  let done = false;

  const processRawLine = (raw: string) => {
    // Fast trim bounds without allocating (handles ASCII + Unicode \s including U+00A0).
    let s = 0;
    let e = raw.length;
    while (s < e && isWsCode(raw.charCodeAt(s))) s++;
    while (e > s && isWsCode(raw.charCodeAt(e - 1))) e--;
    if (s >= e) return;

    const needsPending = pendingMeets || pendingLocation || pendingOfficeHours || pendingTextbook;
    const firstCode = raw.charCodeAt(s);
    const startsWithEntity = firstCode === 38; // '&' e.g. &nbsp;Office Hours:
    const c0 = firstCode | 32;
    const maybeLabel =
      startsWithEntity ||
      (labeledMeets === undefined && patternMeets === undefined && (c0 === 109 || c0 === 99 || c0 === 108)) ||
      (location === undefined && (c0 === 108 || c0 === 99 || c0 === 114)) ||
      (officeHours === undefined && c0 === 111) ||
      (textbook === undefined && (c0 === 114 || c0 === 116));
    const maybeMeeting = patternMeets === undefined && hasDigit(raw);

    // Skip entity decoding, whitespace collapsing, and all regexes for non-matching lines!
    if (!needsPending && !maybeLabel && !maybeMeeting) return;

    const line = cleanLine(raw.slice(s, e));
    if (line.length === 0) return;

    if (pendingMeets) {
      labeledMeets = line;
      pendingMeets = false;
    }
    if (pendingLocation) {
      location = line;
      pendingLocation = false;
    }
    if (pendingOfficeHours) {
      officeHours = line;
      pendingOfficeHours = false;
    }
    if (pendingTextbook) {
      textbook = line;
      pendingTextbook = false;
    }

    if (maybeMeeting) {
      const m = MEETING_PATTERN.exec(line);
      if (m !== null) patternMeets = m[0].trim();
    }

    if (maybeLabel) {
      const lc0 = line.charCodeAt(0) | 32;
      if (labeledMeets === undefined && patternMeets === undefined && !pendingMeets && (lc0 === 109 || lc0 === 99 || lc0 === 108)) {
        const m = MEETS_LABEL.exec(line);
        if (m !== null) {
          const val = line.slice(m[0].length).replace(LABEL_SEP, "").trim();
          if (val) labeledMeets = val;
          else pendingMeets = true;
        }
      }
      if (location === undefined && !pendingLocation && (lc0 === 108 || lc0 === 99 || lc0 === 114)) {
        const m = LOCATION_LABEL.exec(line);
        if (m !== null) {
          const val = line.slice(m[0].length).replace(LABEL_SEP, "").trim();
          if (val) location = val;
          else pendingLocation = true;
        }
      }
      if (officeHours === undefined && !pendingOfficeHours && lc0 === 111) {
        const m = OFFICE_HOURS_LABEL.exec(line);
        if (m !== null) {
          const val = line.slice(m[0].length).replace(LABEL_SEP, "").trim();
          if (val) officeHours = val;
          else pendingOfficeHours = true;
        }
      }
      if (textbook === undefined && !pendingTextbook && (lc0 === 114 || lc0 === 116)) {
        const m = TEXTBOOK_LABEL.exec(line);
        if (m !== null) {
          const val = line.slice(m[0].length).replace(LABEL_SEP, "").trim();
          if (val) textbook = val;
          else pendingTextbook = true;
        }
      }
    }

    if (
      patternMeets !== undefined &&
      location !== undefined &&
      officeHours !== undefined &&
      textbook !== undefined
    ) {
      done = true;
    }
  };

  const html = syllabusBody;
  const len = html.length;
  let cur = "";
  let prevSpace = true;

  const flush = () => {
    if (cur.length > 0) {
      if (cur.indexOf("\n") === -1) {
        processRawLine(cur);
      } else {
        let pos = 0;
        while (pos < cur.length && !done) {
          const nl = cur.indexOf("\n", pos);
          const end = nl === -1 ? cur.length : nl;
          if (end > pos) processRawLine(cur.slice(pos, end));
          pos = nl === -1 ? cur.length : nl + 1;
        }
      }
      cur = "";
    }
    prevSpace = true;
  };

  let i = 0;
  while (i < len && !done) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (i < len) {
        cur = cur.length === 0 ? html.slice(i) : prevSpace ? `${cur} ${html.slice(i)}` : cur + html.slice(i);
      }
      break;
    }
    if (lt > i) {
      const seg = html.slice(i, lt);
      cur = cur.length === 0 ? seg : prevSpace ? `${cur} ${seg}` : cur + seg;
      prevSpace = false;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      const seg = html.slice(lt);
      cur = cur.length === 0 ? seg : prevSpace ? `${cur} ${seg}` : cur + seg;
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
    if (!closing) {
      const skip = isScriptOrStyle(html, nameStart, p);
      if (skip !== null) {
        const closeTag = `</${skip}`;
        const lowerSlice = html.slice(gt + 1).toLowerCase();
        const rel = lowerSlice.indexOf(closeTag);
        if (rel === -1) break;
        const closeGt = html.indexOf(">", gt + 1 + rel + closeTag.length);
        i = closeGt === -1 ? len : closeGt + 1;
        prevSpace = true;
        continue;
      }
    }
    if (isBlockBreakTag(html, nameStart, p, closing)) {
      flush();
    } else {
      prevSpace = true;
    }
    i = gt + 1;
  }
  if (!done) flush();

  const meets = patternMeets || labeledMeets;
  return {
    meets: meets || undefined,
    location: location || undefined,
    officeHours: officeHours || undefined,
    textbook: textbook || undefined,
  };
}

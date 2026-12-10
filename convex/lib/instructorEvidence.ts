export type StaffMember = {
  name: string;
  email?: string;
  role: "teacher" | "ta";
};

const CONTACT_HEADER_RE = /^instructor(?:s)?\s+contact\s+information\s*:/i;
const DR_PREFIX_RE = /^Dr\.?\s+/i;
const ROLE_LINE_RE =
  /^(?:(?:course|lecture\s+\d+)\s+)?instructors?\s*:|^professor\s+|^lecturers?\s*:/i;
const BARE_LABEL_RE = /^(?:instructors?|lecturers?)\s*:\s*$/i;
const TA_SPLIT_RE = /\b(?:TAs?|teaching assistants?)\s*:/i;
const TITLE_RE = /\b(?:dr|professor)\.?\s+/i;
const STRIP_TITLE_RE = /^(?:professor|dr\.?)\s+|^(?:instructors?|lecturers?)\s*:\s*/i;
const NAME_SPLIT_RE = /[,(|]/;
const PROPER_NAME_RE = /^[A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+){1,3}$/u;
const SKIP_CONTACT_LINE_RE = /^TA|^teaching assistant|^professor|^Dr\./i;
const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;

function words(s: string): string[] {
  const len = s.length;
  for (let i = 0; i < len; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      return s
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/);
    }
  }
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    const isAlnum =
      (c >= 97 && c <= 122) ||
      (c >= 65 && c <= 90) ||
      (c >= 48 && c <= 57);
    if (isAlnum) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      out.push(s.slice(start, i).toLowerCase());
      start = -1;
    }
  }
  if (start !== -1) out.push(s.slice(start).toLowerCase());
  return out;
}

interface StaffIndexEntry {
  person: StaffMember;
  name: string;
  email: string | undefined;
  first: string;
  last: string;
  emailLower: string | undefined;
}

const staffEntryCache = new WeakMap<StaffMember, StaffIndexEntry>();

function buildStaffIndex(staff: StaffMember[]): StaffIndexEntry[] {
  const out = new Array<StaffIndexEntry>(staff.length);
  for (let i = 0; i < staff.length; i++) {
    const person = staff[i];
    let entry = staffEntryCache.get(person);
    if (entry === undefined || entry.name !== person.name || entry.email !== person.email) {
      const parts = words(person.name);
      entry = {
        person,
        name: person.name,
        email: person.email,
        first: parts[0],
        last: parts[parts.length - 1],
        emailLower: person.email?.toLowerCase(),
      };
      staffEntryCache.set(person, entry);
    }
    out[i] = entry;
  }
  return out;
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

function readNextNonEmptyLines(text: string, fromPos: number, maxCount: number): string[] {
  const len = text.length;
  const out: string[] = [];
  let pos = fromPos;
  while (pos < len && out.length < maxCount) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    let s = pos;
    let e = lineEnd;
    while (s < e && isWsCode(text.charCodeAt(s))) s++;
    while (e > s && isWsCode(text.charCodeAt(e - 1))) e--;
    if (e > s) out.push(text.slice(s, e));
    pos = nl === -1 ? len : nl + 1;
  }
  return out;
}

/** Only explicit teaching-role labels establish identity; roster order never does. */
export function identifyInstructors(
  text: string,
  staff: StaffMember[],
): StaffMember[] {
  const len = text.length;
  if (len === 0) return [];
  const found = new Map<string, StaffMember>();
  let staffIndex: StaffIndexEntry[] | undefined;
  let contactUntil = -1;
  let nonEmptyIdx = 0;
  let pos = 0;

  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const nextPos = nl === -1 ? len : nl + 1;

    let s = pos;
    let e = lineEnd;
    while (s < e && isWsCode(text.charCodeAt(s))) s++;
    while (e > s && isWsCode(text.charCodeAt(e - 1))) e--;
    pos = nextPos;
    if (s >= e) continue;

    const curIdx = nonEmptyIdx++;
    // Fast 1st-char gate: skip ~80% of syllabus lines with zero allocations or regex calls.
    const c0 = text.charCodeAt(s) | 32;
    const maybeContactDr = curIdx < contactUntil && c0 === 100; // 'd'
    if (
      !maybeContactDr &&
      c0 !== 105 && // 'i' (instructor)
      c0 !== 99 && // 'c' (course instructor)
      c0 !== 108 && // 'l' (lecture / lecturer)
      c0 !== 112 // 'p' (professor)
    ) {
      continue;
    }

    const line = text.slice(s, e);
    if (c0 === 105 && CONTACT_HEADER_RE.test(line)) {
      contactUntil = curIdx + 24;
      continue;
    }
    const inContact = maybeContactDr && DR_PREFIX_RE.test(line);
    if (!inContact && !ROLE_LINE_RE.test(line)) continue;

    if (staffIndex === undefined) staffIndex = buildStaffIndex(staff);

    let nextLines: string[] | undefined;
    let evidence = line;
    if (BARE_LABEL_RE.test(line)) {
      nextLines = readNextNonEmptyLines(text, nextPos, 3);
      if (nextLines.length > 0) evidence += " " + nextLines[0];
    }
    const taIdx = evidence.search(TA_SPLIT_RE);
    if (taIdx !== -1) evidence = evidence.slice(0, taIdx);

    const evidenceLower = evidence.toLowerCase();
    let tokenSet: Set<string> | undefined;
    let hasTitle: boolean | undefined;
    const matches: StaffMember[] = [];
    for (let k = 0; k < staffIndex.length; k++) {
      const entry = staffIndex[k];
      if (entry.emailLower !== undefined && evidenceLower.includes(entry.emailLower)) {
        matches.push(entry.person);
        continue;
      }
      if (tokenSet === undefined) tokenSet = new Set(words(evidence));
      if (tokenSet.has(entry.last)) {
        if (tokenSet.has(entry.first)) {
          matches.push(entry.person);
        } else {
          if (hasTitle === undefined) hasTitle = TITLE_RE.test(evidence);
          if (hasTitle) matches.push(entry.person);
        }
      }
    }
    if (matches.length === 0) {
      const name = evidence
        .replace(STRIP_TITLE_RE, "")
        .split(NAME_SPLIT_RE)[0]
        .trim();
      if (PROPER_NAME_RE.test(name)) matches.push({ name, role: "teacher" });
    }

    let email: string | undefined;
    if (matches.length === 1) {
      email = evidence.indexOf("@") !== -1 ? EMAIL_RE.exec(evidence)?.[0] : undefined;
      if (email === undefined) {
        if (nextLines === undefined) nextLines = readNextNonEmptyLines(text, nextPos, 3);
        for (let j = 0; j < nextLines.length; j++) {
          const nlLine = nextLines[j];
          if (nlLine.indexOf("@") === -1 || SKIP_CONTACT_LINE_RE.test(nlLine)) continue;
          email = EMAIL_RE.exec(nlLine)?.[0];
          if (email !== undefined) break;
        }
      }
    }
    for (let m = 0; m < matches.length; m++) {
      const person = matches[m];
      found.set(person.name, {
        ...person,
        ...(matches.length === 1 && email ? { email } : {}),
        role: "teacher",
      });
    }
  }

  return [...found.values()];
}

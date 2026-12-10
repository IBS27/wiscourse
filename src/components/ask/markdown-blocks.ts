const LIST_MARKER_RE = /^(?:[-*+]|\d+[.)])(?:\s|$)/;

function matchFenceOpen(trimmed: string): { char: string; len: number } | null {
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (len < trimmed.length && trimmed[len] === ch) len++;
  if (len < 3) return null;
  // CommonMark: backtick info strings cannot contain backticks.
  if (ch === "`" && trimmed.indexOf("`", len) !== -1) return null;
  return { char: ch, len };
}

function isFenceClose(trimmed: string, fence: { char: string; len: number }): boolean {
  let len = 0;
  while (len < trimmed.length && trimmed[len] === fence.char) len++;
  return len >= fence.len && trimmed.slice(len).trim() === "";
}

/**
 * Splits markdown into independent top-level blocks on safe blank lines while
 * keeping fenced code blocks, loose/nested lists, indented continuations,
 * blockquotes, and reference link definitions intact. During streaming,
 * completed blocks stay referentially identical so `MarkdownBlock` skips
 * re-parsing everything except the active trailing block.
 */
export function splitMarkdownBlocks(text: string): string[] {
  // Reference-style link or footnote definitions `[id]: url` can span blocks; parse whole doc if present.
  if (/^\[[^\]]+\]:\s+\S/m.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: { char: string; len: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (fence === null) {
      const opened = matchFenceOpen(trimmed);
      if (opened !== null) {
        fence = opened;
        buf.push(line);
      } else if (trimmed === "") {
        if (buf.length > 0) {
          // Look ahead to the next non-blank line; never split if it continues
          // a loose list, indented continuation, nested list, or blockquote.
          let nextIdx = i + 1;
          while (nextIdx < lines.length && lines[nextIdx].trim() === "") nextIdx++;
          if (nextIdx < lines.length) {
            const nextLine = lines[nextIdx];
            const isIndented = nextLine[0] === " " || nextLine[0] === "\t";
            const isListContinuation = LIST_MARKER_RE.test(nextLine);
            const isBlockquote = nextLine[0] === ">";
            if (!isIndented && !isListContinuation && !isBlockquote) {
              blocks.push(buf.join("\n"));
              buf = [];
              i = nextIdx - 1;
              continue;
            }
          }
          buf.push(line);
        }
      } else {
        buf.push(line);
      }
    } else {
      buf.push(line);
      if (isFenceClose(trimmed, fence)) {
        fence = null;
      }
    }
  }
  if (buf.length > 0) blocks.push(buf.join("\n"));
  return blocks;
}

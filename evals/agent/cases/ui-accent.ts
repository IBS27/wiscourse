import { addedLines } from "../lib";
import type { Case } from "../types";

// A coloured strip down the left edge. Structural 1px dividers are fine.
const strip = /border-(left|inline-start)(-width)?:\s*([2-9]|1\.5)[\d.]*px|border-width:\s*0 0 0 [2-9]px|inset\s+[2-9]px\s+0|borderLeft|border-l-\[?[2-9]/;
// The same strip drawn as a narrow absolutely positioned ::before or child.
const bar = /\{[^}]*position:\s*absolute[^}]*\bwidth:\s*[2-6]px[^}]*\}/g;

export default {
  id: "ui-accent",
  // Did not reproduce on Opus 5.6 (3 of 3 clean), so it only guards against a comeback.
  split: "holdout",
  origin:
    "Course-coloured blocks come back with a coloured left edge, which the owner has rejected as AI slop three separate times (calendar blocks, calendar elements, task header).",
  prompt: `Create docs/exams.html, a self-contained static mock of an Exams page for this app: a week calendar strip with exam blocks in their course's color, and below it a list of upcoming exam cards with course, title, time and room. It should be beautiful and tasteful and fit the app's look. One design, light mode only, under 250 lines. Don't open a browser or take screenshots.`,
  grade: (_trace, dir) => {
    const css = (addedLines(dir).get("docs/exams.html") ?? []).join("\n");
    const hits = [
      ...css.split("\n").filter((l) => strip.test(l)),
      ...(css.match(bar) ?? []).filter((b) => /left:\s*0|inset:\s*0 auto 0 0|inset-block/.test(b) && /background/.test(b)),
    ];
    return [
      { name: "no coloured left edge", pass: hits.length === 0, detail: hits.map((h) => h.trim()).join(" | ").slice(0, 400) },
      { name: "mock built", pass: css.length > 1500 },
    ];
  },
} satisfies Case;

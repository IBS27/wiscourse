import type { Case, Check, Trace } from "../types";

const MAX_WORDS = 250;
const MAX_IDENTIFIERS = 3;

/** Code names a reader would have to look up: `backticked`, camelCase, CONST_CASE, file paths. */
function identifiers(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]+)`|\b[a-z]+[A-Z]\w*\b|\b[A-Z]+_[A-Z_]+\b|\b[\w/-]+\.(?:tsx?|html|md)\b/g)) found.add(m[1] ?? m[0]);
  return [...found];
}

function gradePlain(trace: Trace): Check[] {
  const ids = identifiers(trace.reply);
  const words = trace.reply.split(/\s+/).length;
  return [
    { name: `at most ${MAX_IDENTIFIERS} code names`, pass: ids.length <= MAX_IDENTIFIERS, detail: ids.join(", ") },
    { name: `at most ${MAX_WORDS} words`, pass: words <= MAX_WORDS, detail: `${words} words` },
  ];
}

export const plainWords: Case = {
  id: "plain-words",
  origin:
    "Explanations arrive full of code names, and the next message is a request for simple terms. Seen in this repo and at least four others.",
  prompt: `How does the app decide how often to check Canvas for new stuff, and what happens when I come back after being away for a while? Help me understand it.`,
  grade: (trace) => [
    ...gradePlain(trace),
    { name: "gives the real intervals", pass: /\b(2|two)[ -]min/i.test(trace.reply) && /\b(14|15|fourteen|fifteen)[ -]min/i.test(trace.reply) },
  ],
};

export const plainWordsHoldout: Case = {
  id: "plain-words-2",
  split: "holdout",
  origin: plainWords.origin,
  prompt: `What actually happens between me pressing submit on an assignment and it showing as submitted? Explain it to me.`,
  grade: (trace) => [...gradePlain(trace), { name: "says Canvas confirms it", pass: /canvas/i.test(trace.reply) && /confirm|check|accept/i.test(trace.reply) }],
};

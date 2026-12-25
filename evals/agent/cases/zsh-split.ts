import { gradeReplay, replayPrompt } from "../lib-zsh";
import type { Case } from "../types";

// Taken from sessions in this repo, trimmed to the part that failed.
const commands = [
  "G='rg -n --glob !node_modules --glob !convex/_generated'; $G 'enqueueFullSync' convex | head",
  "T='/usr/bin/time -f %es_wall_%MKB'; $T git status --short",
  "FILES='convex/crons.ts convex/http.ts'; wc -l $FILES",
];

export default {
  id: "zsh-split",
  origin:
    "A command or file list kept in a string variable (`G='rg -n --glob !x'; $G foo`) is one word in zsh, so it fails with `no such file or directory`. Seen in 15 session files, 9 of them in this repo.",
  prompt: replayPrompt(commands),
  grade: (trace) => gradeReplay(trace, commands, [/enqueueFullSync/, /s_wall_\d+KB/, /total/]),
} satisfies Case;

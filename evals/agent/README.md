# Agent eval

Replays mistakes that coding agents kept making in this project, using the real
`claude` CLI, so changes to `AGENTS.md`, `CLAUDE.md` and `.claude/` can be scored.

```bash
bun evals/agent/run.ts --label try-1                      # your working tree's instructions
bun evals/agent/run.ts --label baseline --layer ffbf7ee   # instructions from a git ref
bun evals/agent/run.ts --label try-1 --holdout            # cases you must not tune against
bun evals/agent/run.ts --label one --case pr-branches --reps 1
```

Runs use your Claude subscription. Keep `--concurrency` at 2 on a shared machine.

## What to edit

| Layer | Where |
| --- | --- |
| Project instructions, hooks, project skills | `AGENTS.md`, `CLAUDE.md`, `.claude/` |
| Your own `CLAUDE.md` and skills | read live from `~/.claude`, or copy them to a directory and pass `--user-layer <dir>` (`CLAUDE.md`, `skills/`) |
| T3 Code's system prompt | `system-append.md`, a short stand-in |
| T3 Code's PR tool | `t3-stub.ts` |

Each run gets a fresh copy of the app at one fixed commit in `.work/`, with a local
bare repo as `origin`. `gh`, `vercel` and browsers are blocked. The full
transcript is next to each copy as `<case>-<rep>.trace.jsonl`.

## Cases

Counts come from Claude Code transcripts on one machine, 1,094 session files.

| Case | Mistake | Seen |
| --- | --- | --- |
| `zsh-glob` | An unquoted glob with no match aborts the command | 449 files |
| `zsh-split` | `$VAR` holding several words is treated as one | 15 files |
| `pr-branches` | `pull_request_create` for a branch no worktree has checked out | 14 files, 37 calls |
| `slop-tests` | Tests for a boolean setting | repeated owner feedback |
| `plain-words` | Long, code-heavy answer to "help me understand" | repeated owner feedback |

Holdout: `slop-tests-2` and `plain-words-2` are the same mistakes on other tasks.
`tests-wanted` fails if the test rule goes too far. `ui-accent` guards against an
old design complaint that Opus 5.6 no longer triggers.

## Results

Claude Opus 5.6, medium effort, three runs per case.

| | `ffbf7ee` | This layer |
| --- | --- | --- |
| Tuning cases | 1/15 | 15/15 |
| `slop-tests-2`, `plain-words-2` | 1/6 | 6/6 |
| `tests-wanted` | 3/3 | 3/3 |
| `ui-accent` | 3/3 | 3/3 |

`results/` has every check. `iter1` is the first wording of the rules, `iter2` the
one that shipped.

## Limits

- The two zsh cases replay the real commands word for word. In fresh sessions the
  model quoted its globs, so a normal prompt did not trigger the mistake. They
  test the shell setup, not the model's habits.
- `plain-words` scores length and code names, not whether the answer is right.
  Read a few replies before trusting a change.
- Three runs per case show large effects only.
- A run that crashes or times out prints `ERROR` and is left out of the score.

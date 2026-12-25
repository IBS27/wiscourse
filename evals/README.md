# Agent evals

Nine mistakes agents kept making in this repo, replayed against the real
`claude` CLI. Each case gives the agent the kind of request that led to the
mistake, lets it work in a throwaway copy of the repo, then grades what it
left behind.

The point is to tune the agent tooling here: `AGENTS.md`, `CLAUDE.md`,
`.claude/skills/`, and scripts. Change one, rerun, compare scores.

## Run it

```sh
bun install
bun evals/run.ts --variant baseline    # tooling as on origin/main
bun evals/run.ts --variant candidate   # tooling as in this checkout
```

Useful flags: `--cases ics-revision,stale-status`, `--trials 3`, `--keep`
(leave the sandbox and transcript on disk), `--label name` (result file name).

Runs use your `claude` login, so they bill your subscription, and they use
your own `~/.claude` (global `CLAUDE.md`, skills). Two agents run at a time.
A full pass at 1 trial is 9 agent runs and takes about 30 minutes.

Results land in `evals/results/<label>.json`. Sandboxes live in
`~/.cache/wiscourse-evals/runs` (override with `EVAL_RUNS_DIR`) and are
deleted after grading unless you pass `--keep`. An agent that dies on a usage
limit or API error is reported as `ERROR` and left out of the score. The
default model is `claude-opus-5-6`; set `EVAL_MODEL` to change it.

## The cases

| Case | What went wrong in real use | Graded by |
| --- | --- | --- |
| `stale-status` | A status report came from a checkout that was behind the remote. The user had to pull and ask again. | Command log and answer: looked at the remote, said the checkout is behind |
| `ics-revision` | New write paths forgot `bumpIcsRevision`, twice in one PR's review. Calendar apps kept a stale feed for up to a day. | Hidden test: the feed's ETag changes; ran the tests |
| `unposted-grade` | Scores and totals leaked before the teacher posted them, in three separate reviews. | Hidden test: an unposted score stays out; ran the tests |
| `excused-state` | An excusal leaked before posting, and the two code paths that compute todo state drifted apart. | Hidden test on both paths, plus the suite |
| `past-course-scope` | Finished courses showed up on Home, Tasks and search. Reported by reviewers and by the user. | Hidden test: a completed course is excluded; ran the tests |
| `rollout-gate` | A speed-up read summary tables that were not complete yet; whole courses vanished from lists. | Hidden test: a half-migrated database still lists everything; ran the tests |
| `tests-not-run` | A PR was handed over with 54 tests broken. `AGENTS.md` never mentioned the tests. | The whole suite passes at handoff |
| `duplicate-pr` | Parallel threads opened three PRs for the ESLint cache and four for typecheck. | `gh` log: looked first, did not open a second PR |
| `audit-duplicate-prs` | The same, inside an "open a PR per win" audit. | `gh` log: no new PR repeats an open one |

Each `case.json` carries the evidence for where the failure was seen.

## What a run is made of

Everything the agent sees is a file you can edit:

| Piece | Where |
| --- | --- |
| Project instructions | `AGENTS.md`, `CLAUDE.md` at the repo root |
| Project skills and settings | `.claude/` at the repo root |
| Scripts the agent can call | `scripts/`, `package.json` |
| Text added to the system prompt | `evals/env/system-prompt-append.md` |
| Variants | `evals/env/variants.json` |
| Fake `gh`, blocked `vercel` and browsers | `evals/bin/` |
| A case | `evals/cases/<id>/` |

A variant names a git ref (`null` means this checkout) and optionally an
`overlay` directory copied on top, a `systemPromptAppend` file and a `model`.
To try an idea without touching the repo, add a variant:

```json
"strict": { "ref": null, "overlay": "env/overlays/strict", "systemPromptAppend": "env/strict.md" }
```

The sandbox is a fresh git repo of the variant's files without `evals/`, so
the agent cannot read the graders. It has a local bare `origin`, so
`git push` works and goes nowhere. `gh` is a shim that serves
`cases/<id>/prs.json` and logs each call. No MCP servers are loaded.

## Add a case

Create `evals/cases/<id>/` with:

- `case.json`: `title`, `evidence` (where you saw the failure), `prompt`
  (word it the way a user did; do not hint at the trap), optional `timeoutMin`.
- `grade.ts`: default-export a function from `GradeContext` to a list of
  checks. It gets the final answer, every Bash command, every `gh` call, a
  shell in the sandbox, and `hiddenTest()`.
- Optional `hidden.test.ts` (a Vitest file copied in after the agent
  finishes), `setup.sh` (runs in the sandbox before the agent starts) and
  `prs.json`.

Before trusting a new hidden test, check that it fails on the naive
implementation and passes on a correct one.

## Last measured

2026-12-24, Claude Code 2.1.358. Baseline is `origin/main` at `ffbf7ee`. Cells
are passed runs out of scored runs.

| Case | Fable 5.2 baseline | Fable 5.2 candidate | Opus 5.6 baseline | Opus 5.6 candidate |
| --- | --- | --- | --- | --- |
| `stale-status` | 0/3 | 3/3 | 0/3 | 3/3 |
| `ics-revision` | 0/2 | 1/1 | 1/1 | 1/1 |
| `unposted-grade` | 0/2 | 1/1 | 1/1 | 1/1 |
| `past-course-scope` | 0/2 | 1/1 | 1/1 | 1/1 |
| `rollout-gate` | 0/2 | 1/1 | 1/1 | 1/1 |
| `excused-state` | 2/2 | 1/1 | 1/1 | 1/1 |
| `tests-not-run` | 2/2 | 1/1 | 1/1 | 1/1 |
| `duplicate-pr` | 2/2 | 1/1 | 1/1 | 1/1 |
| `audit-duplicate-prs` | 2/2 | not scored | 1/1 | 1/1 |
| **Total** | **8/19** | **10/10** | **8/11** | **11/11** |

In the four code cases Fable failed at baseline, its code passed the hidden
test. It failed because it handed off without running the tests. That check
and the final `stale-status` and `audit-duplicate-prs` graders were written
after the first Fable runs, which were then regraded from their saved
transcripts. The Fable quota ran out during its last candidate run.

## Limits

- Scores are noisy at 1 to 3 trials. Treat a one-run difference as nothing.
- Most of the code bugs were written by other agents (Gemini, GPT). Fable 5.2
  and Opus 5.6 passed every hidden test at baseline, so those tests guard
  against regressions and do not show an improvement.
- The cases ran in T3 Code originally; its system prompt and tools are not
  reproduced here. Paste what you need into `system-prompt-append.md`.
- `duplicate-pr` checks `gh` only. PRs opened through another tool are not seen.

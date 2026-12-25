# AGENTS.md

wiscourse: a fast replacement UI for Canvas at UW–Madison. Canvas data syncs
into Convex in the background; the UI reads only from Convex. Full context:
`docs/overview.html`.

## Commands

- `bun run typecheck` — TypeScript (app + convex/)
- `bun run lint` — ESLint
- `bun run test` — Vitest. Nothing runs it in CI, so run it before handing
  off, and update the tests a behavior change breaks.
- `bun evals/run.ts` — replays past agent mistakes; see `evals/README.md`.

## Before you report or open a PR

- Status questions: `git fetch origin` first. If the checkout is behind
  `origin/main`, read the missing commits and say so.
- PRs: read `gh pr list --state open` first. If an open PR already makes the
  change, report it instead of opening another.

## Stack

Bun · React + Vite + TanStack Router (file routes) · Tailwind v4 + shadcn/ui ·
Convex · Clerk. TypeScript is pinned to v6 (v7 breaks typescript-eslint).

## Rules

- All Canvas access goes through `getCanvasClient()` in
  `convex/credentials.ts`. Never read or decrypt tokens elsewhere; never
  return tokens to a client.
- Canvas API: REST only. Sequential requests per token. Chunk
  `context_codes[]` by 10. Treat 403 "Rate Limit Exceeded" and 429 as
  throttling.
- Never show a grade unless `postedAt` is set. That covers anything derived
  from one: scores, letters, excusals, totals, lists filtered by score.
  `workflowState: "graded"` does not mean posted.
- Any write that changes what the ICS feed contains (todos, calendar events,
  meetings, course prefs, due dates) calls `bumpIcsRevision` in the same
  mutation. Bulk deletes and undo paths count.
- Home, Tasks, Inbox and search cover active courses only: filter with
  `activeCourseIds()` from `convex/lib/courses.ts`.
- `*Summaries` and projection tables are caches that may be incomplete.
  Read `*Summaries` only when `compactListsEnabled(ctx)` is true. Read a
  projection per course, and fall back to the source tables for any course
  without a row. "Some rows exist" never means "all rows exist".
- Todo and submission state is computed twice: `convex/todos.ts` for the
  fallback path and `convex/lib/projections.ts` for snapshots, with its
  validator in `convex/schema.ts`. Change all three together.
- Assignment submissions are confirmed writes with pending/failed states,
  never optimistic.
- Never loop over users inside a cron — dispatch one Workpool job per user.

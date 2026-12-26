# AGENTS.md

wiscourse: a fast replacement UI for Canvas at UW–Madison. Canvas data syncs
into Convex in the background; the UI reads only from Convex. Full context:
`docs/overview.html`.

## Commands

- `bun run check` — typecheck, lint and tests at once; use this instead of
  running the three in sequence
- `bun run typecheck` — TypeScript (app + convex/)
- `bun run lint` — ESLint
- `bun run test` — Vitest; `bun run test tests/zones.test.ts` runs one file

## Shared machine

Several agents work on this repo at once on one computer.

- While iterating, run only the test files that cover your change. Run
  typecheck, lint and the full test suite once per batch of edits, and always
  before you push. Do not rerun them for a commit that changes no code.
- Run one of typecheck, lint, test or build at a time. Ask subagents to run
  only their own test files; the parent runs the full checks once.
- Make a batch of UI edits before each screenshot pass, and reuse one dev
  server and one browser. Stop both when you finish.

## Stack

Bun · React + Vite + TanStack Router (file routes) · Tailwind v4 + shadcn/ui ·
Convex · Clerk. `tsc` is the native TypeScript 7 compiler, installed as
`@typescript/native`. `typescript` itself stays on v6 for typescript-eslint,
which needs the v6 API.

## Rules

- All Canvas access goes through `getCanvasClient()` in
  `convex/credentials.ts`. Never read or decrypt tokens elsewhere; never
  return tokens to a client.
- Canvas API: REST only. Sequential requests per token. Chunk
  `context_codes[]` by 10. Treat 403 "Rate Limit Exceeded" and 429 as
  throttling.
- Never show a grade unless `postedAt` is set.
- Assignment submissions are confirmed writes with pending/failed states,
  never optimistic.
- Never loop over users inside a cron — dispatch one Workpool job per user.

# AGENTS.md

wiscourse: a fast replacement UI for Canvas at UW–Madison. Canvas data syncs
into Convex in the background; the UI reads only from Convex. Full context:
`docs/overview.html`.

## Commands

- `bun run typecheck` — TypeScript (app + convex/)
- `bun run lint` — ESLint
- `bun run test` — Vitest (whole suite)
- `bunx vitest run tests/<file>.test.ts` — one test file

## Spending compute

This repo is usually worked on by several agents at once on one shared host.
Typecheck and lint each take about 1 GB of memory and 30–45 CPU seconds, and
they were the largest shell cost in past sessions, mostly from being re-run
after every small edit.

- While iterating, run only the test file that covers the change. Run
  typecheck, lint and the whole suite once, when the change is finished.
- Lint only what changed while iterating: `bunx eslint <files>`.
- Do not start typecheck, lint and tests at the same time, and do not start
  them while another one is still running.
- Wait for a command to finish instead of polling its output.
- Keep Vitest to a few workers on a busy host: `bunx vitest run --maxWorkers=4`.
- Stop any dev server or watcher (`vite`, `convex dev`) before finishing.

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
- Never show a grade unless `postedAt` is set.
- Assignment submissions are confirmed writes with pending/failed states,
  never optimistic.
- Never loop over users inside a cron — dispatch one Workpool job per user.

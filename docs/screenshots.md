# Screenshots

`bun run shoot <outDir>` photographs the app's screens in parallel, using the
system Chrome. Start the app first (`bun run dev`).

```sh
bun run shoot /tmp/shots --auth ~/.config/wiscourse/auth.json --course 518311 \
  --variants light,dark,mobile
bun run shoot /tmp/shots --auth ~/.config/wiscourse/auth.json --only grades
bun run shoot /tmp/shots --auth ~/.config/wiscourse/auth.json detail=/todo/assignment%3A123
```

It takes each picture once Convex has answered every query the page asked for,
no skeletons are left, fonts are loaded and the page has been still for 300 ms.
A screen that never gets there within 15 seconds is still saved, but is listed
as `NOT SETTLED` and the command exits with 1. Don't add fixed waits.

`--auth` is a Playwright storage state file. Create one by signing in and
closing the window:

```sh
bunx playwright-core open --channel=chrome \
  --save-storage="$HOME/.config/wiscourse/auth.json" http://localhost:5173
```

The file is a live login and the screenshots show real coursework: keep both
outside the repo. Without `--auth` the screens are photographed signed out.

`--tabs` (default 4) sets how many pages load at once.

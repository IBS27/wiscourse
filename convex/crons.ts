import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Tier 1: cheap change-detection probe. The dispatcher normally wakes itself
// when a user is due (see syncSchedule.ts); this cron only recovers rows left
// without a wake by a deploy, a failed run, or WISCOURSE_BACKGROUND_SYNC
// having been off. It fans out one Workpool job per user — never loop users
// inside a cron (overlapping cron runs are skipped, so a slow loop drops
// cycles silently). About every 15 minutes, on even minutes to stay on the
// dispatcher's 2-minute ticks: between ticks it would probe early.
crons.cron(
  "canvas tripwire",
  "0,14,30,44 * * * *",
  internal.sync.dispatchTripwire,
  {},
);

// Nightly full sync. 09:00 UTC = 03:00/04:00 in Madison.
crons.daily(
  "canvas full sync",
  { hourUTC: 9, minuteUTC: 0 },
  internal.sync.dispatchFullSync,
  {},
);

// Drop PDF previews cached more than 45 days ago. Walks cache rows in
// batches (rescheduling itself), not users. 10:00 UTC, after the full sync.
crons.daily(
  "pdf preview eviction",
  { hourUTC: 10, minuteUTC: 0 },
  internal.pdfCache.evict,
  {},
);

export default crons;

/**
 * Screenshots many screens at once. See docs/screenshots.md.
 *
 *   bun run shoot <outDir> [--base URL] [--auth state.json] [--course ID]
 *                 [--only text] [--variants light,dark,mobile] [--tabs 4]
 *                 [name=/path ...]
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { ConvexSync } from "./convex-sync.ts";

const QUIET_MS = 300;
const TIMEOUT_MS = 15_000;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string", default: "http://localhost:5173" },
    auth: { type: "string" },
    course: { type: "string" },
    only: { type: "string" },
    variants: { type: "string", default: "light" },
    tabs: { type: "string", default: "4" },
    chrome: { type: "string", default: "/usr/bin/google-chrome" },
  },
});

const [outDir, ...pairs] = positionals;
if (!outDir) throw new Error("Usage: bun run shoot <outDir> [options] [name=/path ...]");
const tabs = Number(opts.tabs);
if (!Number.isInteger(tabs) || tabs < 1) throw new Error("--tabs must be a positive whole number");

const VARIANTS = {
  light: { viewport: { width: 1440, height: 900 }, colorScheme: "light" },
  dark: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
  mobile: {
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
} as const;

function screens(): [name: string, route: string][] {
  if (pairs.length > 0) {
    return pairs.map((pair) => {
      const at = pair.indexOf("=");
      if (at < 1) throw new Error(`Expected name=/path, got "${pair}"`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    });
  }
  const list: [string, string][] = [
    ["home", "/"],
    ["inbox", "/inbox"],
    ["courses", "/courses"],
    ["grades", "/grades"],
    ["calendar", "/calendar"],
    ["tasks", "/tasks"],
    ["ask", "/ask"],
    ["settings", "/settings"],
  ];
  if (opts.course) {
    const id = opts.course;
    list.push(
      ["course", `/courses/${id}`],
      ["course-modules", `/courses/${id}/modules`],
      ["course-announcements", `/courses/${id}/announcements`],
      ["course-files", `/courses/${id}/files`],
      ["course-grades", `/grades/${id}`],
    );
  }
  return list;
}

/** Waits for Convex answers, no skeletons, loaded fonts and a still DOM. */
async function settle(page: Page, syncs: ConvexSync[]): Promise<boolean> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    // A signed-in page that has not opened its socket yet only looks finished.
    const synced = opts.auth ? syncs.at(-1)?.settled === true : syncs.every((s) => s.settled);
    if (
      synced &&
      (await page.evaluate((quietMs) => {
        const state = window as unknown as { __lastMutation: number };
        return (
          document.fonts.status === "loaded" &&
          document.querySelector('.animate-pulse, [aria-busy="true"]') === null &&
          performance.now() - state.__lastMutation >= quietMs
        );
      }, QUIET_MS))
    ) {
      return true;
    }
    await page.waitForTimeout(50);
  }
  return false;
}

async function shoot(context: BrowserContext, route: string, file: string): Promise<boolean> {
  const page = await context.newPage();
  try {
    const syncs: ConvexSync[] = [];
    page.on("websocket", (socket) => {
      if (!/\/api\/.*sync/.test(socket.url())) return;
      const sync = new ConvexSync();
      syncs.push(sync);
      socket.on("framesent", ({ payload }) => sync.onSent(String(payload)));
      socket.on("framereceived", ({ payload }) => sync.onReceived(String(payload)));
    });
    await page.addInitScript(() => {
      const state = window as unknown as { __lastMutation: number };
      state.__lastMutation = performance.now();
      new MutationObserver(() => {
        state.__lastMutation = performance.now();
      }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.goto(new URL(route, opts.base).href, { waitUntil: "load" });
    const settled = await settle(page, syncs);
    await page.screenshot({ path: file });
    return settled;
  } finally {
    await page.close();
  }
}

const jobs: { variant: keyof typeof VARIANTS; name: string; route: string }[] = [];
for (const variant of opts.variants.split(",")) {
  if (!Object.hasOwn(VARIANTS, variant)) throw new Error(`Unknown variant "${variant}"`);
  for (const [name, route] of screens()) {
    if (opts.only && !name.includes(opts.only)) continue;
    jobs.push({ variant: variant as keyof typeof VARIANTS, name, route });
  }
}
if (jobs.length === 0) throw new Error("No screens match");

fs.mkdirSync(outDir, { recursive: true });
const started = Date.now();
const total = jobs.length;
let failures = 0;
const browser = await chromium.launch({ executablePath: opts.chrome });
try {
  const contexts = new Map<string, Promise<BrowserContext>>();
  const contextFor = (variant: keyof typeof VARIANTS) => {
    let context = contexts.get(variant);
    if (!context) {
      context = browser.newContext({
        ...VARIANTS[variant],
        timezoneId: "America/Chicago",
        storageState: opts.auth,
      });
      contexts.set(variant, context);
    }
    return context;
  };
  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const file = path.join(outDir, `${job.variant}-${job.name}.png`);
      try {
        const settled = await shoot(await contextFor(job.variant), job.route, file);
        if (!settled) failures += 1;
        console.log(settled ? file : `${file}  NOT SETTLED after ${TIMEOUT_MS / 1000}s`);
      } catch (error) {
        failures += 1;
        console.error(`${file}  FAILED: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(tabs, total) }, worker));
} finally {
  await browser.close();
}
console.log(`${total - failures}/${total} settled in ${((Date.now() - started) / 1000).toFixed(1)}s`);
if (failures > 0) process.exitCode = 1;

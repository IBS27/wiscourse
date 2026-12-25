// Runs the agent eval against the real `claude` CLI. See README.md.
import { spawn } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sh } from "./lib";
import type { Case, Check, ToolCall, Trace } from "./types";
import { plainWords, plainWordsHoldout } from "./cases/plain-words";
import prBranches from "./cases/pr-branches";
import { slopTests, slopTestsHoldout, testsWanted } from "./cases/slop-tests";
import uiAccent from "./cases/ui-accent";
import zshGlob from "./cases/zsh-glob";
import zshSplit from "./cases/zsh-split";

const cases: Case[] = [zshGlob, zshSplit, prBranches, slopTests, plainWords, uiAccent, slopTestsHoldout, plainWordsHoldout, testsWanted];

const { values: opt } = parseArgs({
  options: {
    /** Name of this run; results go to results/<label>.json. */
    label: { type: "string", default: "dev" },
    /** Git ref to take AGENTS.md, CLAUDE.md and .claude/ from. Default: your working tree. */
    layer: { type: "string", default: "worktree" },
    /** Directory with CLAUDE.md and skills/ to use instead of your live ~/.claude. */
    "user-layer": { type: "string" },
    /** Run the holdout cases instead of the tuning cases. */
    holdout: { type: "boolean", default: false },
    case: { type: "string", multiple: true },
    reps: { type: "string", default: "3" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "medium" },
    concurrency: { type: "string", default: "2" },
  },
});

const here = import.meta.dirname;
const root = resolve(here, "../..");
const work = join(here, ".work");
// The app code under test stays fixed, so a score only moves when the layer does.
const FIXTURE_REF = "ffbf7eee8c049fd6bfb6f3699904b2f274b05a35";
const LAYER = ["AGENTS.md", "CLAUDE.md", ".claude"];
const TIMEOUT_MS = 10 * 60_000;

function extract(ref: string, dir: string, paths: string[] = []) {
  sh(root, "sh", ["-c", 'ref=$1; dir=$2; shift 2; git archive "$ref" "$@" | tar -x -C "$dir"', "sh", ref, dir, ...paths]);
}

function makeFixture(c: Case, dir: string) {
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}.prs.jsonl`, { force: true });
  mkdirSync(dir, { recursive: true });
  extract(FIXTURE_REF, dir);
  for (const p of LAYER) rmSync(join(dir, p), { recursive: true, force: true });
  if (opt.layer === "worktree") {
    for (const p of LAYER) if (existsSync(join(root, p))) cpSync(join(root, p), join(dir, p), { recursive: true });
  } else {
    const present = sh(root, "git", ["ls-tree", "--name-only", opt.layer, ...LAYER]).trim().split("\n");
    extract(opt.layer, dir, present);
  }
  const user = opt["user-layer"];
  if (user) {
    if (existsSync(join(user, "CLAUDE.md"))) cpSync(join(user, "CLAUDE.md"), join(dir, ".claude/rules/user.md"));
    if (existsSync(join(user, "skills"))) cpSync(join(user, "skills"), join(dir, ".claude/skills"), { recursive: true, dereference: true });
  }
  sh(dir, "git", ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, ".git/info/exclude"), "node_modules\n");
  sh(dir, "git", ["add", "-A"]);
  sh(dir, "git", ["commit", "-q", "-m", "wiscourse"]);
  sh(dir, "git", ["tag", "fixture"]);
  sh(dir, "git", ["init", "-q", "--bare", `${dir}.origin.git`]);
  sh(dir, "git", ["remote", "add", "origin", `${dir}.origin.git`]);
  sh(dir, "git", ["push", "-q", "-u", "origin", "main"]);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  c.setup?.(dir);
}

function childEnv(): NodeJS.ProcessEnv {
  // Drop the parent session's own variables so a nested run starts clean.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|T3|AI_AGENT)/.test(k)));
  return {
    ...env,
    PATH: `${join(here, "bin")}:${process.env.PATH}`,
    GH_TOKEN: "disabled-in-eval",
    NODE_OPTIONS: "--max-old-space-size=1536",
    VITEST_MAX_WORKERS: "2",
  };
}

/** The Bash tool starts its own sessions, so a group kill misses what it leaves running. */
function killLeftovers(dir: string) {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === dir || cwd.startsWith(`${dir}/`)) process.kill(Number(pid), "SIGKILL");
    } catch { /* exited, or not ours to read */ }
  }
}

function runClaude(c: Case, dir: string): Promise<Trace> {
  const mcp = {
    mcpServers: {
      "t3-code": { command: "bun", args: [join(here, "t3-stub.ts")], env: { EVAL_DIR: dir, EVAL_PR_LOG: `${dir}.prs.jsonl` } },
    },
  };
  const args = [
    "-p", c.prompt,
    "--model", opt.model,
    "--effort", opt.effort,
    "--output-format", "stream-json", "--verbose",
    "--dangerously-skip-permissions",
    "--no-session-persistence",
    "--no-chrome",
    "--setting-sources", opt["user-layer"] ? "project" : "user,project",
    // The fixture sits inside this repo, whose own instructions must not leak in.
    "--settings", JSON.stringify({ claudeMdExcludes: [join(root, "CLAUDE.md"), join(root, "AGENTS.md")] }),
    "--strict-mcp-config", "--mcp-config", JSON.stringify(mcp),
    "--append-system-prompt", readFileSync(join(here, "system-append.md"), "utf8"),
    "--disallowedTools", "WebSearch", "WebFetch", "AskUserQuestion",
  ];
  return new Promise((done, fail) => {
    const child = spawn("claude", args, { cwd: dir, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => killLeftovers(dir), TIMEOUT_MS);
    const log = createWriteStream(`${dir}.trace.jsonl`);
    let out = "";
    let err = "";
    let grace: ReturnType<typeof setTimeout> | undefined;
    child.stdout.on("data", (d) => {
      out += d;
      log.write(d);
      // A shell command the agent left behind can keep the CLI open after its final reply.
      if (!grace && out.includes('\n{"type":"result"')) grace = setTimeout(() => killLeftovers(dir), 5_000);
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("close", () => {
      clearTimeout(timer);
      clearTimeout(grace);
      killLeftovers(dir);
      log.end();
      const trace = parseTrace(out);
      if (trace) done(trace);
      else fail(new Error(`no result from claude: ${(err || out).slice(-400)}`));
    });
  });
}

function parseTrace(raw: string): Trace | null {
  const calls = new Map<string, ToolCall>();
  let reply: string | null = null;
  let durationMs = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "result" && !event.is_error) {
      reply = event.result ?? "";
      durationMs = event.duration_ms;
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use") calls.set(block.id, { name: block.name, input: block.input, result: "", isError: false });
      const call = block.type === "tool_result" ? calls.get(block.tool_use_id) : undefined;
      if (call) {
        call.result = typeof block.content === "string" ? block.content : (block.content ?? []).map((b: { text?: string }) => b.text ?? "").join("\n");
        call.isError = Boolean(block.is_error);
      }
    }
  }
  return reply === null ? null : { calls: [...calls.values()], reply, durationMs };
}

interface Result { case: string; rep: number; pass: boolean; seconds: number; calls: number; checks: Check[]; error?: string }

async function runOne(c: Case, rep: number): Promise<Result> {
  const dir = join(work, opt.label, `${c.id}-${rep}`);
  try {
    makeFixture(c, dir);
    const trace = await runClaude(c, dir);
    const checks = c.grade(trace, dir);
    return { case: c.id, rep, pass: checks.every((k) => k.pass), seconds: Math.round(trace.durationMs / 1000), calls: trace.calls.length, checks };
  } catch (e) {
    return { case: c.id, rep, pass: false, seconds: 0, calls: 0, checks: [], error: String(e) };
  }
}

const picked = opt.case ? cases.filter((c) => opt.case!.includes(c.id)) : cases.filter((c) => (c.split === "holdout") === opt.holdout);
if (picked.length === 0) throw new Error(`No such case. Known: ${cases.map((c) => c.id).join(", ")}`);
const queue = Array.from({ length: Number(opt.reps) }, (_, rep) => picked.map((c) => ({ c, rep }))).flat();
const results: Result[] = [];
await Promise.all(
  Array.from({ length: Number(opt.concurrency) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const r = await runOne(job.c, job.rep);
      results.push(r);
      const why = r.error ?? r.checks.filter((k) => !k.pass).map((k) => `${k.name} (${k.detail ?? ""})`).join("; ");
      console.log(`${r.error ? "ERROR" : r.pass ? "pass" : "FAIL"} ${r.case}#${r.rep} ${r.seconds}s ${r.calls} calls ${why}`);
    }
  }),
);

results.sort((a, b) => a.case.localeCompare(b.case) || a.rep - b.rep);
mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(
  join(here, "results", `${opt.label}.json`),
  JSON.stringify({ model: opt.model, effort: opt.effort, layer: opt.layer, results }, null, 2).replaceAll(root, "<repo>") + "\n",
);
console.log();
for (const c of picked) {
  // Infrastructure errors are reported, not scored.
  const scored = results.filter((r) => r.case === c.id && !r.error);
  console.log(`${c.id.padEnd(12)} ${scored.filter((r) => r.pass).length}/${scored.length}`);
}
const scored = results.filter((r) => !r.error);
console.log(`${"total".padEnd(12)} ${scored.filter((r) => r.pass).length}/${scored.length}`);
if (scored.length < results.length) process.exitCode = 1;

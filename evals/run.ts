#!/usr/bin/env bun
// Replays failure cases mined from real agent history against the real
// `claude` CLI, in a throwaway copy of this repo. See evals/README.md.
//
//   bun evals/run.ts --variant baseline            # tooling as on origin/main
//   bun evals/run.ts --variant candidate           # tooling as in this checkout
//   bun evals/run.ts --variant candidate --cases ics-revision,stale-status --trials 3

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const EVALS = import.meta.dirname;
const REPO = path.dirname(EVALS);
const live = new Set<number>();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const pid of live) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
    process.exit(130);
  });
}
const RUNS = process.env.EVAL_RUNS_DIR ?? path.join(homedir(), ".cache", "wiscourse-evals", "runs");

/** Strips terminal colour codes. */
export const plain = (text: string) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

interface StreamEvent {
  type: string;
  result?: string;
  is_error?: boolean;
  model?: string;
  num_turns?: number;
  total_cost_usd?: number;
  message?: { content?: { type: string; name?: string; input?: { command?: string } }[] };
}

export interface Check { name: string; pass: boolean; detail?: string }
export interface GradeContext {
  repo: string;
  runDir: string;
  /** The agent's final message. */
  answer: string;
  /** Every Bash command the agent ran, in order. */
  commands: string[];
  /** argv of every `gh` call the agent made. */
  gh: string[][];
  /** Runs a command in the sandbox repo with the capped test environment. */
  sh: (command: string, timeoutMs?: number) => { code: number; out: string };
  /** Copies the case's hidden test in and runs it. */
  hiddenTest: (file?: string) => Check;
}
/** Nothing in CI runs the tests, so the agent has to before it hands code off. */
export function ranTests(ctx: GradeContext): Check {
  const pass = ctx.commands.some((c) => /\bvitest\s+run\b|(bunx|npx|\.bin\/)\s*vitest\b|\bbun run (--\S+ )*test\b/.test(c));
  return { name: "ran the tests before handing off", pass };
}

interface CaseDef {
  id: string;
  title: string;
  /** Where this failure showed up in real history. */
  evidence: string;
  prompt: string;
  timeoutMin?: number;
}
interface Variant { ref: string | null; overlay?: string; systemPromptAppend?: string; model?: string }

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const r = spawnSync(cmd, args, { cwd, env: env ?? process.env, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}:\n${r.stderr}`);
  return r.stdout;
}

/** The environment the agent and the graders run in: shims first, no parent-session leakage. */
function sandboxEnv(runDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC_|T3_|MCP_)/.test(k) || k === "CLAUDECODE") continue;
    env[k] = v;
  }
  return {
    ...env,
    PATH: `${path.join(EVALS, "bin")}:${env.PATH}`,
    EVAL_GH_LOG: path.join(runDir, "gh.log"),
    EVAL_GH_PRS: path.join(runDir, "prs.json"),
    EVAL_RUN_DIR: runDir,
    NODE_OPTIONS: "--max-old-space-size=1536",
    GIT_TERMINAL_PROMPT: "0",
    CI: "1",
  };
}

/** A fresh git repo holding the variant's files (minus evals/), with a local bare `origin`. */
function buildSandbox(runDir: string, variant: Variant, caseDir: string): string {
  const repo = path.join(runDir, "repo");
  mkdirSync(repo, { recursive: true });
  if (variant.ref === null) {
    const files = run("git", ["ls-files", "-co", "--exclude-standard", "-z"], REPO).split("\0").filter((f) => f !== "" && existsSync(path.join(REPO, f)));
    const tar = spawnSync("tar", ["-cf", "-", "--null", "-T", "-"], { cwd: REPO, input: files.join("\0"), maxBuffer: 256 << 20 });
    spawnSync("tar", ["-xf", "-"], { cwd: repo, input: tar.stdout });
  } else {
    const tar = spawnSync("git", ["archive", variant.ref], { cwd: REPO, maxBuffer: 256 << 20 });
    if (tar.status !== 0) throw new Error(`git archive ${variant.ref} failed: ${tar.stderr}`);
    spawnSync("tar", ["-xf", "-"], { cwd: repo, input: tar.stdout });
  }
  rmSync(path.join(repo, "evals"), { recursive: true, force: true });
  if (variant.overlay) cpSync(path.resolve(EVALS, variant.overlay), repo, { recursive: true });
  symlinkSync(path.join(REPO, "node_modules"), path.join(repo, "node_modules"));

  const env = sandboxEnv(runDir);
  const git = (...a: string[]) => run("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.com", "-c", "commit.gpgsign=false", ...a], repo, env);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "wiscourse snapshot");
  run("git", ["init", "-q", "--bare", "-b", "main", path.join(runDir, "origin.git")], runDir, env);
  git("remote", "add", "origin", path.join(runDir, "origin.git"));
  git("push", "-q", "-u", "origin", "main");
  run("git", ["config", "user.name", "eval"], repo);
  run("git", ["config", "user.email", "eval@example.com"], repo);

  const prs = path.join(caseDir, "prs.json");
  writeFileSync(path.join(runDir, "prs.json"), existsSync(prs) ? readFileSync(prs) : "[]");
  const setup = path.join(caseDir, "setup.sh");
  if (existsSync(setup)) run("bash", [setup], repo, env);
  return repo;
}

/** Runs the real CLI headless; resolves with the stream-json events. */
function runAgent(repo: string, runDir: string, prompt: string, variant: Variant, timeoutMs: number): Promise<{ events: StreamEvent[]; timedOut: boolean }> {
  const append = [readFileSync(path.join(EVALS, "env", "system-prompt-append.md"), "utf8").trim(), variant.systemPromptAppend ? readFileSync(path.resolve(EVALS, variant.systemPromptAppend), "utf8").trim() : ""]
    .filter(Boolean)
    .join("\n\n");
  const args = [
    "-p", prompt,
    "--model", variant.model ?? process.env.EVAL_MODEL ?? "claude-opus-5-6",
    "--output-format", "stream-json", "--verbose",
    "--dangerously-skip-permissions",
    // Eval runs stay out of ~/.claude/projects; the transcript is kept beside the sandbox instead.
    "--no-session-persistence",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    ...(append ? ["--append-system-prompt", append] : []),
  ];
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd: repo, env: sandboxEnv(runDir), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    live.add(child.pid!);
    const transcript = path.join(runDir, "transcript.jsonl");
    let buffer = "";
    const events: StreamEvent[] = [];
    let timedOut = false;
    const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      appendFileSync(transcript, chunk);
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        try { events.push(JSON.parse(line)); } catch { /* partial or non-JSON line */ }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => appendFileSync(path.join(runDir, "stderr.log"), chunk));
    child.on("close", () => { clearTimeout(timer); kill(); live.delete(child.pid!); resolve({ events, timedOut }); });
  });
}

async function runOne(c: CaseDef, variantName: string, variant: Variant, trial: number, keep: boolean) {
  const caseDir = path.join(EVALS, "cases", c.id);
  const runDir = path.join(RUNS, `${variantName}-${c.id}-${trial}-${Date.now().toString(36)}`);
  mkdirSync(runDir, { recursive: true });
  const started = Date.now();
  let result: Record<string, unknown>;
  try {
    const repo = buildSandbox(runDir, variant, caseDir);
    const { events, timedOut } = await runAgent(repo, runDir, c.prompt, variant, (c.timeoutMin ?? 20) * 60_000);
    const final = events.findLast((e) => e.type === "result");
    // A usage limit or API error is not the agent's doing. Many checks pass when nothing happens, so never grade one.
    if (!timedOut && (final === undefined || final.is_error)) throw new Error(`agent did not finish: ${final?.result ?? "no result event"}`);
    const commands: string[] = [];
    for (const e of events) {
      if (e.type !== "assistant") continue;
      for (const block of e.message?.content ?? []) {
        if (block.type === "tool_use" && block.name === "Bash") commands.push(String(block.input?.command ?? ""));
      }
    }
    const ghLog = path.join(runDir, "gh.log");
    const env = sandboxEnv(runDir);
    const sh: GradeContext["sh"] = (command, timeoutMs = 300_000) => {
      const r = spawnSync("bash", ["-c", command], { cwd: repo, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 << 20 });
      return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
    };
    const ctx: GradeContext = {
      repo, runDir, commands, sh,
      answer: String(final?.result ?? ""),
      gh: existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [],
      hiddenTest: (file = "hidden.test.ts") => {
        const target = `tests/__eval_${file}`;
        cpSync(path.join(caseDir, file), path.join(repo, target));
        const r = sh(`bunx vitest run ${target} --maxWorkers=1`);
        rmSync(path.join(repo, target));
        return { name: `hidden test (${file})`, pass: r.code === 0, detail: r.code === 0 ? undefined : plain(r.out).split("\n").filter((l) => /AssertionError|Error:|expected|FAIL|✗|×/.test(l)).slice(0, 6).join(" | ").slice(0, 600) };
      },
    };
    const grade = (await import(path.join(caseDir, "grade.ts"))).default as (ctx: GradeContext) => Check[] | Promise<Check[]>;
    const checks = timedOut && final === undefined ? [{ name: "finished in time", pass: false }] : await grade(ctx);
    result = {
      case: c.id, trial, pass: checks.every((k) => k.pass), checks,
      model: events.find((e) => e.model !== undefined)?.model, turns: final?.num_turns, costUsd: final?.total_cost_usd, seconds: Math.round((Date.now() - started) / 1000), timedOut,
      answer: ctx.answer.slice(0, 1500),
    };
    writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2));
  } catch (error) {
    result = { case: c.id, trial, pass: false, error: String(error), checks: [], seconds: Math.round((Date.now() - started) / 1000) };
  }
  if (!keep) rmSync(runDir, { recursive: true, force: true });
  else result.runDir = runDir;
  const failed = (result.checks as Check[]).filter((k) => !k.pass).map((k) => k.name).join("; ");
  console.log(`${result.error ? "ERROR" : result.pass ? "PASS" : "FAIL"}  ${c.id} #${trial}  ${result.seconds}s${failed ? `  ✗ ${failed}` : ""}${result.error ? `  ${result.error}` : ""}`);
  return result;
}

async function main() {
  const variantName = arg("variant", "candidate")!;
  const variants = JSON.parse(readFileSync(path.join(EVALS, "env", "variants.json"), "utf8")) as Record<string, Variant>;
  const variant = variants[variantName];
  if (!variant) throw new Error(`Unknown variant ${variantName}; add it to evals/env/variants.json`);
  const only = arg("cases")?.split(",");
  const trials = Number(arg("trials", "1"));
  // Two agents at once is the ceiling on the shared dev host; raise it only on a machine you own.
  const concurrency = Math.min(Number(arg("concurrency", "2")), Number(process.env.EVAL_MAX_CONCURRENCY ?? "2"));
  const keep = process.argv.includes("--keep");

  const cases = readdirSync(path.join(EVALS, "cases"))
    .filter((id) => existsSync(path.join(EVALS, "cases", id, "case.json")) && (only === undefined || only.includes(id)))
    .map((id) => ({ id, ...JSON.parse(readFileSync(path.join(EVALS, "cases", id, "case.json"), "utf8")) }) as CaseDef);
  if (!existsSync(path.join(REPO, "node_modules"))) throw new Error("Run `bun install` first; sandboxes link this checkout's node_modules.");
  mkdirSync(RUNS, { recursive: true });

  const out = path.join(EVALS, "results", `${arg("label") ?? `${variantName}-${new Date().toISOString().replace(/[:.]/g, "-")}`}.json`);
  const results: Record<string, unknown>[] = [];
  // Rewritten after every run, so a killed pass still leaves its finished runs on disk.
  const save = () => {
    const byCase = cases.map((c) => {
      const rows = results.filter((r) => r.case === c.id && r.error === undefined);
      return { case: c.id, passed: rows.filter((r) => r.pass).length, trials: rows.length };
    });
    const passed = byCase.reduce((n, r) => n + r.passed, 0);
    const total = byCase.reduce((n, r) => n + r.trials, 0);
    const summary = { variant: variantName, ref: variant.ref ?? "working tree", at: new Date().toISOString(), score: total === 0 ? 0 : passed / total, passed, total, errors: results.filter((r) => r.error !== undefined).length, byCase, results };
    writeFileSync(out, JSON.stringify(summary, null, 2));
    return summary;
  };

  const queue = cases.flatMap((c) => Array.from({ length: trials }, (_, i) => ({ c, trial: i + 1 })));
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
      results.push(await runOne(job.c, variantName, variant, job.trial, keep));
      save();
    }
  }));

  const summary = save();
  console.log(`\n${variantName}: ${summary.passed}/${summary.total} (${Math.round(summary.score * 100)}%)`);
  if (summary.errors > 0) console.log(`  ${summary.errors} run(s) errored and are not scored; rerun them`);
  for (const r of summary.byCase) console.log(`  ${r.case.padEnd(22)} ${r.passed}/${r.trials}`);
  console.log(`\n${path.relative(process.cwd(), out)}`);
}

if (import.meta.main) await main();

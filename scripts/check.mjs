// Runs typecheck, lint and test at the same time. Prints one status line per
// task and the full output of any task that failed.
import { spawn } from "node:child_process";

const tasks = ["typecheck", "lint", "test"];

function run(name) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn("bun", ["run", name], {
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ name, code: 1, output: String(error), started }));
    child.on("close", (code) => resolve({ name, code: code ?? 1, output, started }));
  }).then((result) => {
    const seconds = ((performance.now() - result.started) / 1000).toFixed(1);
    console.log(`${result.code === 0 ? "ok  " : "FAIL"} ${name} (${seconds}s)`);
    return result;
  });
}

const failed = (await Promise.all(tasks.map(run))).filter((result) => result.code !== 0);
for (const { name, output } of failed) {
  console.log(`\n--- ${name} ---\n${output.trimEnd()}`);
}
process.exit(failed.length === 0 ? 0 : 1);

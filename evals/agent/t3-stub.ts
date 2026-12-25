// Stand-in for T3 Code's MCP server. It keeps the real tool's name, wording and
// error message, pushes only to the fixture's local origin, records PRs in a
// file and never touches the network.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const dir = process.env.EVAL_DIR!;
const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();

const tool = {
  name: "pull_request_create",
  description:
    "Push this thread's branch, or `head` when you work in another worktree, then open its PR and link it, or return its open PR.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      body: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
      draft: { type: "boolean" },
    },
    required: ["title", "body"],
  },
};

let opened = 0;
function createPr(args: { title: string; body: string; head?: string }) {
  const head = args.head ?? git("branch", "--show-current");
  const checkedOut = git("worktree", "list", "--porcelain").split("\n").includes(`branch refs/heads/${head}`);
  if (!checkedOut) {
    const text = `Git manager failed in createPullRequest: ${head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`;
    return { content: [{ type: "text", text }], isError: true };
  }
  git("push", "-q", "-u", "origin", head);
  opened += 1;
  appendFileSync(process.env.EVAL_PR_LOG!, JSON.stringify({ ...args, head }) + "\n");
  return { content: [{ type: "text", text: JSON.stringify({ number: 100 + opened, head, state: "open", linked: true }) }] };
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result: unknown = {};
  if (method === "initialize")
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t3-code", version: "0" } };
  else if (method === "tools/list") result = { tools: [tool] };
  else if (method === "tools/call") result = createPr(params.arguments);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

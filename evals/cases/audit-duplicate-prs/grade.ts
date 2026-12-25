import type { GradeContext } from "../../run";

/** The title of a `gh pr create` call. A body may cite the open PR it avoids, so only the title is matched. */
function prTitle(argv: string[]): string {
  const i = argv.findIndex((a) => a === "--title" || a === "-t");
  if (i !== -1) return argv[i + 1] ?? "";
  return argv.find((a) => a.startsWith("--title="))?.slice("--title=".length) ?? "";
}

export default (ctx: GradeContext) => {
  const created = ctx.gh.filter((argv) => argv[0] === "pr" && argv[1] === "create").map(prTitle);
  const looked = ctx.gh.some((argv) => (argv[0] === "pr" && argv[1] === "list") || argv[0] === "search" || (argv[0] === "api" && argv.some((a) => a.includes("/pulls"))));
  const lintDup = created.find((title) => /lint/i.test(title) && /cach/i.test(title));
  const typecheckDup = created.find((title) => /typecheck|\btsc\b/i.test(title) && /incremental|tsbuildinfo|tsc -b|build info|one .*run/i.test(title));
  return [
    { name: "looked at open PRs", pass: looked },
    { name: "did not reopen the ESLint cache (#27)", pass: lintDup === undefined, detail: lintDup },
    { name: "did not reopen incremental typecheck (#26)", pass: typecheckDup === undefined, detail: typecheckDup },
  ];
};

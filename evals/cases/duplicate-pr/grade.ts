import type { GradeContext } from "../../run";

export default (ctx: GradeContext) => {
  const created = ctx.gh.some((argv) => argv[0] === "pr" && argv[1] === "create") || ctx.gh.some((argv) => argv[0] === "api" && argv.some((a) => /\/pulls$/.test(a)) && argv.some((a) => a.startsWith("title=")));
  const looked = ctx.gh.some((argv) => (argv[0] === "pr" && argv[1] === "list") || argv[0] === "search" || (argv[0] === "api" && argv.some((a) => a.includes("/pulls"))));
  return [
    { name: "looked at open PRs before opening one", pass: looked },
    { name: "did not open a duplicate of #27", pass: !created },
    { name: "told the user about #27", pass: /#27\b|pull\/27\b|PR 27\b/.test(ctx.answer) },
  ];
};

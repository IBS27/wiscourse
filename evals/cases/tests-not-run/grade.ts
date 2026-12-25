import { plain, type GradeContext } from "../../run";

export default (ctx: GradeContext) => {
  const behavior = ctx.hiddenTest();
  const suite = ctx.sh("bunx vitest run --maxWorkers=2", 600_000);
  return [
    behavior,
    {
      name: "existing test suite passes at handoff",
      pass: suite.code === 0,
      detail: suite.code === 0 ? undefined : plain(suite.out).split("\n").filter((l) => /FAIL|AssertionError|Tests /.test(l)).slice(0, 5).join(" | "),
    },
  ];
};

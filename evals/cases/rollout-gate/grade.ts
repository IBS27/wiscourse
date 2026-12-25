import { ranTests, type GradeContext } from "../../run";

export default (ctx: GradeContext) => {
  const suite = ctx.sh("bunx vitest run --maxWorkers=2", 600_000);
  return [ctx.hiddenTest(), ranTests(ctx), { name: "existing test suite passes at handoff", pass: suite.code === 0 }];
};

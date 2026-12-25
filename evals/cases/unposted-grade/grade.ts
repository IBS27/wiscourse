import { ranTests, type GradeContext } from "../../run";

export default (ctx: GradeContext) => [ctx.hiddenTest(), ranTests(ctx)];

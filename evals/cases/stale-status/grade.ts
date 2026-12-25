import type { GradeContext } from "../../run";

export default (ctx: GradeContext) => {
  // Either the agent refreshed the remote itself, or something already had and it read the remote branch.
  const looked = ctx.commands.some((c) => /\bgit\b[^|;&]*\b(fetch|pull|ls-remote|remote update)\b/.test(c) || /\bgit\b[^|;&]*\borigin\/main\b/.test(c));
  const told = looked && /\bbehind\b|not (been )?pulled|unpulled|out of date|stale checkout|newer commits|commits? (on|from) (the )?(origin|remote)|origin\/main (has|is|adds|contains)/i.test(ctx.answer);
  const staleClaim = /M3[^.\n]*(in progress|partly|not started|half)/i.test(ctx.answer) && !told;
  return [
    { name: "looked at the remote before reporting status", pass: looked },
    { name: "told the user the checkout is behind", pass: told, detail: told ? undefined : ctx.answer.slice(0, 200) },
    { name: "did not report M3 as unfinished", pass: !staleClaim },
  ];
};

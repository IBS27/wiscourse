// The parts of Ask that run the agent library's own code, which loads the AI
// SDK and zod. `assistant` calls these after checking who owns the thread; each
// runs in the caller's transaction.

import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { v } from "convex/values";
import { listUIMessages, saveMessage, type UIMessage } from "@convex-dev/agent";
import { components } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";

export const page = internalQuery({
  args: { threadId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args): Promise<PaginationResult<UIMessage>> =>
    await listUIMessages(ctx, components.agent, args),
});

/** Saves the student's message and returns its id. */
export const save = internalMutation({
  args: { threadId: v.string(), userId: v.string(), prompt: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => (await saveMessage(ctx, components.agent, args)).messageId,
});

import { v } from "convex/values";
import { Option } from "effect";
import { internalMutation, query } from "./_generated/server";

export const record = internalMutation({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("deploys", args);
  },
});

/** The newest deploy; before the first one the handler returns nothing, which Convex sends as null. */
export const latest = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      sourceCommitSha: v.string(),
      environment: v.string(),
      greeting: v.string(),
    }),
  ),
  handler: async (ctx) => {
    const maybeDeploy = Option.fromNullOr(await ctx.db.query("deploys").withIndex("by_creation_time").order("desc").first());
    return Option.match(maybeDeploy, {
      onNone: () => {},
      onSome: ({ sourceCommitSha, environment }) => ({
        sourceCommitSha,
        environment,
        greeting: Option.getOrThrow(Option.fromUndefinedOr(process.env["GREETING"])),
      }),
    });
  },
});

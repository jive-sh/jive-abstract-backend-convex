import { expect, test } from "bun:test";
import { type DataModelFromSchemaDefinition, type QueryBuilder, defineSchema, defineTable, makeFunctionReference, queryGeneric } from "convex/server";
import { type GenericId, v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Schema, Struct } from "effect";

/**
 * What README.md's "Where Convex takes null or undefined" tells a backend to write, run against an in-memory Convex. This
 * package's own audit reads this file, so each form is also one the audit accepts.
 */

const schema = defineSchema({
  devices: defineTable({
    account: v.string(),
    nickname: v.optional(v.string()),
  }),
  events: defineTable({
    device: v.optional(v.id("devices")),
    outcome: v.string(),
  }).index("by_device_and_outcome", ["device", "outcome"]),
  limits: defineTable({
    account: v.string(),
    limit: v.union(v.number(), v.null()),
  }),
});

const query: QueryBuilder<DataModelFromSchemaDefinition<typeof schema>, "public"> = queryGeneric;
const accountOf = query({
  args: { id: v.id("devices") },
  returns: v.union(v.null(), v.string()),
  handler: async ({ db }, { id }) =>
    Option.match(Option.fromNullOr(await db.get(id)), {
      onNone: () => {},
      onSome: ({ account }) => account,
    }),
});

const start = () =>
  convexTest(schema, {
    "./_generated/api.js": async () => ({}),
    "./devices.ts": async () => ({ accountOf }),
  });

const encodePage = Schema.encodeSync(
  Schema.Struct({
    numItems: Schema.Number,
    cursor: Schema.OptionFromNullOr(Schema.String),
  }),
);

test("pagination starts at the first page for no cursor, and goes on from one", () =>
  start().run(async ({ db }) => {
    for (const account of ["a", "b", "c"]) await db.insert("devices", { account });
    const pageAfter = (maybeCursor: Option.Option<string>) =>
      db
        .query("devices")
        .withIndex("by_creation_time")
        .paginate(encodePage({ numItems: 2, cursor: maybeCursor }));
    const first = await pageAfter(Option.none());
    expect(first.page.map(({ account }) => account)).toEqual(["a", "b"]);
    const second = await pageAfter(Option.some(first.continueCursor));
    expect(second.page.map(({ account }) => account)).toEqual(["c"]);
  }));

const DeviceId = Schema.declare((value: unknown): value is GenericId<"devices"> => typeof value === "string");
const encodeDevice = Schema.encodeSync(Schema.Tuple([Schema.Literal("device"), Schema.OptionFromUndefinedOr(DeviceId)]));

test("an index range finds the rows without the field for none, and goes on to the index's next field", () =>
  start().run(async ({ db }) => {
    const device = await db.insert("devices", { account: "a" });
    const unknownPending = await db.insert("events", { outcome: "pending" });
    await db.insert("events", { outcome: "done" });
    const knownPending = await db.insert("events", {
      outcome: "pending",
      device,
    });
    const pendingOf = async (maybeDevice: Option.Option<GenericId<"devices">>) => {
      const events = db.query("events").withIndex("by_device_and_outcome", (q) => q.eq(...encodeDevice(["device", maybeDevice])).eq("outcome", "pending"));
      return (await events.take(256)).map(({ _id }) => _id);
    };
    expect(await pendingOf(Option.none())).toEqual([unknownPending]);
    expect(await pendingOf(Option.some(device))).toEqual([knownPending]);
    const known = await db
      .query("events")
      .withIndex("by_device_and_outcome", (q) => q.gt(...encodeDevice(["device", Option.none()])))
      .take(256);
    expect(known.map(({ _id }) => _id)).toEqual([knownPending]);
  }));

test("rows without a field can be filtered in code", () =>
  start().run(async ({ db }) => {
    await db.insert("devices", { account: "a", nickname: "laptop" });
    await db.insert("devices", { account: "b" });
    const unnamed = (await db.query("devices").withIndex("by_creation_time").take(256)).filter((device) =>
      Option.isNone(Option.fromUndefinedOr(device.nickname)),
    );
    expect(unnamed.map(({ account }) => account)).toEqual(["b"]);
  }));

test("replacing a document with itself less a field removes the field", () =>
  start().run(async ({ db }) => {
    const id = await db.insert("devices", { account: "a", nickname: "laptop" });
    const device = Option.getOrThrow(Option.fromNullOr(await db.get(id)));
    await db.replace(id, Struct.omit(device, ["nickname"]));
    expect(Object.keys(Option.getOrThrow(Option.fromNullOr(await db.get(id)))).sort()).toEqual(["_creationTime", "_id", "account"]);
  }));

const encodeLimit = Schema.encodeSync(
  Schema.Struct({
    account: Schema.String,
    limit: Schema.OptionFromNullOr(Schema.Number),
  }),
);

test("a field whose validator takes null is stored as null for none", () =>
  start().run(async ({ db }) => {
    await db.insert("limits", encodeLimit({ account: "a", limit: Option.none() }));
    const stored = Option.getOrThrow(Option.fromNullOr(await db.query("limits").withIndex("by_creation_time").first()));
    expect(JSON.stringify(stored)).toContain('"limit":null');
  }));

test("a function that returns nothing answers null", async () => {
  const backend = start();
  const reference = makeFunctionReference<"query", { id: GenericId<"devices"> }>("devices:accountOf");
  const id = await backend.run(({ db }) => db.insert("devices", { account: "a" }));
  expect(await backend.query(reference, { id })).toBe("a");
  await backend.run(({ db }) => db.delete(id));
  expect(JSON.stringify(await backend.query(reference, { id }))).toBe("null");
});

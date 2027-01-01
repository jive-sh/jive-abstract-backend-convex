import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import { latest, record } from "../convex/deploys";
import schema from "../convex/schema";

const start = () =>
  convexTest(schema, {
    "./_generated/api.js": async () => ({}),
    "./deploys.ts": async () => ({ latest, record }),
  });

describe("example-backend-convex deploys", () => {
  test("latest returns none before any deploy is recorded", async () => {
    const backend = start();
    const maybeLatest = Option.fromNullOr(await backend.query(api.deploys.latest, {}));
    expect(Option.isNone(maybeLatest)).toBe(true);
  });

  test("record persists a deploy and latest returns the newest one", async () => {
    const backend = start();
    const maybeFirst = Option.fromNullOr(
      await backend.mutation(internal.deploys.record, {
        sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        environment: "Production",
      }),
    );
    expect(Option.isNone(maybeFirst)).toBe(true);

    const maybeSecond = Option.fromNullOr(
      await backend.mutation(internal.deploys.record, {
        sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        environment: "Production",
      }),
    );
    expect(Option.isNone(maybeSecond)).toBe(true);

    const maybeLatest = Option.fromNullOr(await backend.query(api.deploys.latest, {}));
    expect(Option.isSome(maybeLatest)).toBe(true);
    if (Option.isSome(maybeLatest)) {
      expect(maybeLatest.value).toEqual({
        sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        environment: "Production",
      });
    }
  });
});

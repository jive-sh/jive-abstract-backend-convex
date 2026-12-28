import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Option, Schema } from "effect";
import { CI_STEP_TIMINGS_ENV } from "jive-abstract-library";
import { auditConvexScans, findConvexScanProblems, formatConvexScanFindings } from "./convex-scans";

const root = resolve(import.meta.dir, "../../..");
const scratch = join(tmpdir(), `convex-scans-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Minimal Convex server query declarations matching `convex/dist/esm-types/server/query.d.ts` and `database.d.ts`. */
const CONVEX_STUB: Readonly<Record<string, string>> = {
  "node_modules/convex/package.json": JSON.stringify({
    name: "convex",
    exports: { "./server": { types: "./dist/esm-types/server/index.d.ts" } },
  }),
  "node_modules/convex/dist/esm-types/server/query.d.ts": `export interface Doc { readonly _id: string; readonly name: string; readonly email: string; }
export interface PaginationOptions { readonly cursor: string | null; readonly numItems: number; }
export interface PaginationResult<T> { readonly page: Array<T>; readonly isDone: boolean; readonly continueCursor: string; }
export interface OrderedQuery<T> extends AsyncIterable<T> {
  filter(predicate: (q: { eq(a: unknown, b: unknown): boolean; field(name: string): unknown }) => boolean): this;
  paginate(opts: PaginationOptions): Promise<PaginationResult<T>>;
  collect(): Promise<Array<T>>;
  take(n: number): Promise<Array<T>>;
  first(): Promise<T | null>;
  unique(): Promise<T | null>;
}
export interface Query<T> extends OrderedQuery<T> {
  order(order: "asc" | "desc"): OrderedQuery<T>;
}
export interface QueryInitializer<T> extends Query<T> {
  fullTableScan(): Query<T>;
  withIndex(indexName: string, indexRange?: (q: { eq(field: string, value: unknown): unknown; lt(field: string, value: unknown): unknown }) => unknown): Query<T>;
  withSearchIndex(indexName: string, searchFilter: (q: { search(field: string, value: string): unknown }) => unknown): OrderedQuery<T>;
}
`,
  "node_modules/convex/dist/esm-types/server/database.d.ts": `import type { Doc, QueryInitializer } from "./query.js";
export interface BaseTableReader {
  query(): QueryInitializer<Doc>;
}
export interface BaseDatabaseReader {
  query(tableName: string): QueryInitializer<Doc>;
  table(tableName: string): BaseTableReader;
}
export interface GenericDatabaseReader extends BaseDatabaseReader {
  system: BaseDatabaseReader;
}
`,
  "node_modules/convex/dist/esm-types/server/index.d.ts": `export type { Doc, OrderedQuery, PaginationOptions, PaginationResult, Query, QueryInitializer } from "./query.js";
export type { BaseDatabaseReader, BaseTableReader, GenericDatabaseReader } from "./database.js";
`,
};

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "convex-consumer", type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        noEmit: true,
        target: "esnext",
        lib: ["esnext"],
        module: "preserve",
        moduleResolution: "bundler",
        strict: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }),
    ...CONVEX_STUB,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(join(root, "node_modules", "effect"), join(dir, "node_modules", "effect"));
  return dir;
}

const PRELUDE = `import { Option } from "effect";
import type { Doc, GenericDatabaseReader, OrderedQuery, PaginationOptions, Query, QueryInitializer } from "convex/server";
declare const ctx: { readonly db: GenericDatabaseReader };
declare const db: GenericDatabaseReader;
declare const opts: PaginationOptions;
export const keep = [Option.none(), ctx, db, opts];
`;

test("flags every form of full-table scan and unbounded Convex read", () => {
  const code = `${PRELUDE}
class Service {
  constructor(private readonly ctx: { readonly db: GenericDatabaseReader }) {}
  async bad() {
    const a = await this.ctx.db.query("users").fullTableScan().take(10);
    const b = await this.ctx.db.query("users").take(10);
    const maybeC = Option.fromNullOr(await ctx.db.query("users").first());
    const maybeD = Option.fromNullOr(await db.query("users").unique());
    const e = await db.query("users").paginate(opts);
    const f = await db.query("users").order("desc").take(10);
    const g = await db.query("users").filter((q) => q.eq(q.field("name"), "a")).take(10);
    const h = await db.system.query("_storage").take(5);
    const i = await db.table("users").query().take(5);
    const qInit = ctx.db.query("users");
    const j = await qInit.take(10);
    const widened: OrderedQuery<Doc> = ctx.db.query("users");
    const k = await widened.take(10);
    const widenedIter: AsyncIterable<Doc> = ctx.db.query("users");
    const l = await ctx.db.query("users").withIndex("by_creation_time").filter((q) => q.eq(q.field("email"), "a")).take(10);
    const m = await ctx.db.query("users").withIndex("by_creation_time").order("desc").filter((q) => q.eq(q.field("email"), "a")).take(10);
    const n = await ctx.db.query("users").collect();
    const o = await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).collect();
    const p = await ctx.db.query("users").withSearchIndex("search_name", (q) => q.search("name", "a")).collect();
    const qIndexed = ctx.db.query("users").withIndex("by_email");
    const r = await qIndexed.collect();
    const s = await qIndexed.order("desc").collect();
    const seen: Array<Doc> = [];
    for await (const doc of ctx.db.query("users")) seen.push(doc);
    for await (const doc of qIndexed) seen.push(doc);
    return [a, b, maybeC, maybeD, e, f, g, h, i, j, k, widenedIter, l, m, n, o, p, r, s, seen];
  }
}
function consumeOrdered(q: OrderedQuery<Doc>) {
  return q.take(5);
}
export const passedWidened = consumeOrdered(ctx.db.query("users"));
export function genericCollect<Q extends Query<Doc>>(q: Q) {
  return q.collect();
}
export const service = Service;
`;
  const dir = makeFixture({ "src/bad.ts": code });
  const findings = findConvexScanProblems({
    rootDir: dir,
    maybeFiles: Option.none(),
  });

  const byLine = new Map<number, Array<string>>();
  for (const { line, rule } of findings) {
    const maybeExisting = Option.fromUndefinedOr(byLine.get(line));
    if (Option.isSome(maybeExisting)) maybeExisting.value.push(rule);
    else byLine.set(line, [rule]);
  }
  const summary = [...byLine.entries()].sort((a, b) => a[0] - b[0]);
  expect(summary).toEqual([
    [11, ["no-convex-full-table-scan"]], // fullTableScan()
    [12, ["no-convex-full-table-scan"]], // .take(10) without index
    [13, ["no-convex-full-table-scan"]], // .first() without index
    [14, ["no-convex-full-table-scan"]], // .unique() without index
    [15, ["no-convex-full-table-scan"]], // .paginate() without index
    [16, ["no-convex-full-table-scan"]], // .order() without index
    [17, ["no-convex-full-table-scan"]], // .filter() without index (deduped with .take)
    [18, ["no-convex-full-table-scan"]], // db.system.query() without index
    [19, ["no-convex-full-table-scan"]], // db.table().query() without index
    [21, ["no-convex-full-table-scan"]], // variable-assigned qInit.take(10)
    [22, ["no-convex-full-table-scan"]], // widened to OrderedQuery
    [24, ["no-convex-full-table-scan"]], // widened to AsyncIterable
    [25, ["no-convex-full-table-scan"]], // withIndex("by_creation_time").filter(...)
    [26, ["no-convex-full-table-scan"]], // withIndex("by_creation_time").order("desc").filter(...)
    [27, ["no-convex-full-table-scan", "no-convex-unbounded-read"]], // query().collect()
    [28, ["no-convex-unbounded-read"]], // withIndex().collect()
    [29, ["no-convex-unbounded-read"]], // withSearchIndex().collect()
    [31, ["no-convex-unbounded-read"]], // variable qIndexed.collect()
    [32, ["no-convex-unbounded-read"]], // qIndexed.order().collect()
    [34, ["no-convex-full-table-scan", "no-convex-unbounded-read"]], // for await on query()
    [35, ["no-convex-unbounded-read"]], // for await on qIndexed
    [42, ["no-convex-full-table-scan"]], // consumeOrdered(ctx.db.query("users"))
    [44, ["no-convex-unbounded-read"]], // genericCollect<Q extends Query<Doc>>
  ]);

  const formatted = formatConvexScanFindings(findings);
  expect(formatted).toContain("src/bad.ts:11:");
  expect(formatted).toContain("no-convex-full-table-scan");
  expect(formatted).toContain("no-convex-unbounded-read");
}, 30_000);

test("allows indexed bounded Convex queries and ignores non-Convex .collect() and for await", async () => {
  const code = `${PRELUDE}
class CustomBuilder {
  collect(): ReadonlyArray<string> {
    return ["a"];
  }
  fullTableScan(): CustomBuilder {
    return this;
  }
  take(_n: number): ReadonlyArray<string> {
    return ["a"];
  }
}

async function* plainStream(): AsyncIterable<string> {
  yield "a";
}

function byEmail(q: QueryInitializer<Doc>) {
  return q.withIndex("by_email", (r) => r.eq("email", "a")).first();
}

export async function allowed() {
  const maybeA = Option.fromNullOr(await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).first());
  const maybeB = Option.fromNullOr(await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).unique());
  const c = await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).take(20);
  const d = await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).order("desc").take(20);
  const e = await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", "a")).paginate(opts);
  const f = await ctx.db.query("users").withSearchIndex("search_name", (q) => q.search("name", "a")).take(20);
  const g = await ctx.db.query("users").withIndex("by_creation_time").order("desc").take(50);
  const maybeH = Option.fromNullOr(await ctx.db.query("users").withIndex("by_creation_time").first());
  const maybeI = Option.fromNullOr(await ctx.db.query("users").withIndex("by_creation_time").unique());
  const j = await ctx.db.query("users").withIndex("by_creation_time").paginate(opts);
  const k = await ctx.db.query("users").withIndex("by_creation_time", (q) => q.lt("_creationTime", 10)).filter((q) => q.eq(q.field("name"), "a")).take(10);
  const qInit = ctx.db.query("users");
  const l = await qInit.withIndex("by_email", (q) => q.eq("email", "a")).take(5);
  const maybeM = Option.fromNullOr(await byEmail(ctx.db.query("users")));
  const builder = new CustomBuilder();
  const n = builder.fullTableScan().collect();
  const o = builder.take(10);
  const items: Array<string> = [];
  for await (const chunk of plainStream()) items.push(chunk);
  return [maybeA, maybeB, c, d, e, f, g, maybeH, maybeI, j, k, l, maybeM, n, o, items];
}
`;
  const dir = makeFixture({ "src/good.ts": code });
  const findings = findConvexScanProblems({
    rootDir: dir,
    maybeFiles: Option.some(["src/good.ts"]),
  });
  expect(findings).toEqual([]);
  const timingsFile = join(dir, "timings.jsonl");
  const maybePrevious = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
  process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
  try {
    await Effect.runPromise(auditConvexScans({ rootDir: dir, maybeFiles: Option.none() }));
  } finally {
    if (Option.isSome(maybePrevious)) {
      process.env[CI_STEP_TIMINGS_ENV] = maybePrevious.value;
    } else {
      delete process.env[CI_STEP_TIMINGS_ENV];
    }
  }
  const Entry = Schema.fromJsonString(Schema.Struct({ step: Schema.String, startedAtMs: Schema.Number, durationMs: Schema.Number, outcome: Schema.String }));
  const recorded = Schema.decodeSync(Entry)(readFileSync(timingsFile, "utf8").trim());
  expect({ step: recorded.step, outcome: recorded.outcome }).toEqual({ step: "audit:lint-scans", outcome: "success" });
  expect(recorded.durationMs).toBeGreaterThanOrEqual(0);
}, 30_000);

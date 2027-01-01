import { afterEach, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Exit, Layer, pipe } from "effect";
import { PACKAGE_SCHEMA_FILE, renderPackageSchema } from "jive-abstract-library";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConvexCliImpl } from "../modules/convex-cli/impl";
import { PackageJsonSchema } from "../public/manifest";
import { isOneShotDevArgs, runDev } from "./dev";

const FIXTURE_PACKAGE_JSON = resolve(import.meta.dir, "../../../test/fixture/package.json");
const createdDirs: Array<string> = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createBackendDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "backend-convex-dev-unit-")));
  createdDirs.push(dir);
  copyFileSync(FIXTURE_PACKAGE_JSON, join(dir, "package.json"));
  return dir;
}

describe("isOneShotDevArgs", () => {
  test("detects --once among forwarded convex dev arguments", () => {
    expect(isOneShotDevArgs([])).toBe(false);
    expect(isOneShotDevArgs(["--tail-logs", "disable"])).toBe(false);
    expect(isOneShotDevArgs(["--once"])).toBe(true);
    expect(isOneShotDevArgs(["--once", "--typecheck", "disable"])).toBe(true);
  });
});

describe("runDev", () => {
  test("keeps package.schema.json current while running convex dev concurrently, then stops watching when convex dev exits", async () => {
    const backend = createBackendDir();
    const manifest = join(backend, "package.json");
    const schema = join(backend, PACKAGE_SCHEMA_FILE);
    const started = Promise.withResolvers<void>();
    const finishConvexDev = Promise.withResolvers<void>();
    const calls: Array<{ readonly rootDir: string; readonly args: ReadonlyArray<string>; readonly schemaExistedBeforeStart: boolean }> = [];

    const layer = Layer.mergeAll(
      BunFileSystem.layer,
      ConvexCliImpl.mockLayer({
        *dev(input) {
          calls.push({ rootDir: input.rootDir, args: input.args, schemaExistedBeforeStart: existsSync(schema) });
          started.resolve();
          yield* Effect.promise(() => finishConvexDev.promise);
        },
      }),
    );

    const running = Effect.runPromiseExit(pipe(runDev({ rootDir: backend, args: ["--tail-logs", "disable"] }), Effect.provide(layer)));
    await started.promise;

    expect(calls).toEqual([{ rootDir: backend, args: ["--tail-logs", "disable"], schemaExistedBeforeStart: true }]);
    expect(readFileSync(schema, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    rmSync(schema);
    const manifestText = readFileSync(manifest, "utf8");
    while (!existsSync(schema)) {
      writeFileSync(manifest, manifestText);
      await Bun.sleep(250);
    }
    expect(readFileSync(schema, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    finishConvexDev.resolve();
    const exit = await running;
    expect(Exit.isSuccess(exit)).toBe(true);
  }, 30_000);

  test("in --once mode, writes package.schema.json and forwards arguments to convex dev once", async () => {
    const backend = createBackendDir();
    const schema = join(backend, PACKAGE_SCHEMA_FILE);
    const calls: Array<{ readonly rootDir: string; readonly args: ReadonlyArray<string>; readonly schemaExistedBeforeStart: boolean }> = [];

    const layer = Layer.mergeAll(
      BunFileSystem.layer,
      ConvexCliImpl.mockLayer({
        *dev(input) {
          calls.push({ rootDir: input.rootDir, args: input.args, schemaExistedBeforeStart: existsSync(schema) });
        },
      }),
    );

    const exit = await Effect.runPromiseExit(pipe(runDev({ rootDir: backend, args: ["--once", "--typecheck", "disable"] }), Effect.provide(layer)));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls).toEqual([{ rootDir: backend, args: ["--once", "--typecheck", "disable"], schemaExistedBeforeStart: true }]);
    expect(readFileSync(schema, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
  }, 30_000);

  test("fails and stops watching package.json when convex dev exits with an error", async () => {
    const backend = createBackendDir();
    const schema = join(backend, PACKAGE_SCHEMA_FILE);

    const layer = Layer.mergeAll(
      BunFileSystem.layer,
      ConvexCliImpl.mockLayer({
        *dev() {
          return yield* Effect.fail("Could not run `convex dev`: `bunx convex dev` exited with code 1");
        },
      }),
    );

    const exit = await Effect.runPromiseExit(pipe(runDev({ rootDir: backend, args: [] }), Effect.provide(layer)));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("Could not run `convex dev`: `bunx convex dev` exited with code 1");
    expect(existsSync(schema)).toBe(true);
  }, 30_000);
});

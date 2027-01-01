import { Effect, FileSystem, Option, Schedule, Stream, pipe, type PlatformError } from "effect";
import { effunct } from "effective-modules";
import { Cli, PACKAGE_SCHEMA_FILE, packageRootDir, writePackageSchema } from "jive-abstract-library";
import { resolve } from "node:path";
import { backendModules } from "../modules";
import { ConvexCliImpl } from "../modules/convex-cli/impl";
import { PackageJsonSchema } from "../public/manifest";

const PACKAGE_JSON_FILE = "package.json";
const DEBOUNCE = "250 millis";
const APPEARANCE_POLL = "500 millis";

export interface RunDevInput {
  readonly rootDir: string;
  readonly args: ReadonlyArray<string>;
}

/** Whether the forwarded `convex dev` flags ask for a single run rather than continuous watching. */
export function isOneShotDevArgs(args: ReadonlyArray<string>): boolean {
  return args.includes("--once");
}

/**
 * Keeps both `package.schema.json` and `convex/_generated` current in `rootDir`.
 *
 * With `--once`, regenerates `package.schema.json` once and runs `convex dev --once` to completion.
 * Otherwise, writes `package.schema.json`, watches `package.json` for further changes, and runs `convex dev`
 * concurrently so `convex/_generated` stays current against the developer's own or a local deployment as files change.
 */
export function runDev(input: RunDevInput) {
  return Effect.gen(function* () {
    const convexCli = yield* backendModules.ConvexCli;
    const runConvexDev = effunct(convexCli.dev.bind(convexCli));

    if (isOneShotDevArgs(input.args)) {
      yield* regeneratePackageSchema(input.rootDir);
      yield* runConvexDev({ rootDir: input.rootDir, args: input.args });
      return;
    }

    yield* Effect.log(`Watching ${input.rootDir} (${PACKAGE_JSON_FILE})`);
    yield* regeneratePackageSchema(input.rootDir);

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(watchPackageManifest(input.rootDir));
        yield* runConvexDev({ rootDir: input.rootDir, args: input.args });
      }),
    );
  });
}

function regeneratePackageSchema(rootDir: string): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    if (yield* writePackageSchema({ rootDir, schema: PackageJsonSchema })) {
      yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
    }
  });
}

function watchPackageManifest(rootDir: string): Effect.Effect<void, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const changes = watchOnceThere(fs, resolve(rootDir, PACKAGE_JSON_FILE));
    // A regeneration failure is reported and dropped rather than stopping the watcher: a developer
    // often saves package.json mid-edit, and watching should resume on the next valid save.
    yield* pipe(
      Stream.runForEach(Stream.debounce(changes, DEBOUNCE), () =>
        pipe(
          regeneratePackageSchema(rootDir),
          Effect.catch((error) => Effect.log(`Could not regenerate ${PACKAGE_SCHEMA_FILE}: ${error}`)),
        ),
      ),
      Effect.catch((error) => Effect.logWarning(`Stopped watching ${PACKAGE_JSON_FILE} in ${rootDir}: ${error.message}`)),
    );
  });
}

/** The changes to a path. One that isn't there is waited for, and its appearing is the first change. */
function watchOnceThere(fs: FileSystem.FileSystem, path: string): Stream.Stream<FileSystem.WatchEvent, PlatformError.PlatformError> {
  const appearance = pipe(
    Effect.log(`Waiting for ${path}, which doesn't exist yet`),
    Effect.andThen(Effect.repeat(fs.exists(path), { until: (exists) => exists, schedule: Schedule.spaced(APPEARANCE_POLL) })),
    Effect.as<FileSystem.WatchEvent>({ _tag: "Create", path }),
  );
  return pipe(
    fs.watch(path, { recursive: true }),
    Stream.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Stream.concat(Stream.fromEffect(appearance), watchOnceThere(fs, path)),
    ),
  );
}

/**
 * `jive-backend-convex dev`: keeps `package.schema.json` and `convex/_generated` current while the package is being
 * edited, forwarding any extra options to `convex dev`.
 */
export const dev = Cli.passThroughCommand({
  description: "watch this package and keep its generated package.schema.json and convex/_generated current while you work (forwards options to `convex dev`)",
  maybeComplete: Option.none(),
  *run({ args }) {
    const rootDir = yield* packageRootDir;
    yield* pipe(runDev({ rootDir, args }), Effect.provide(ConvexCliImpl.Layer));
  },
});

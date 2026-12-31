import { Effect, Option } from "effect";
import { buildPackageManifest, packageRootDir } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { backendModules } from "../../modules";
import { PackageJsonSchema } from "../../public/manifest";
import { validateBuildTarget } from "./build-target";

export const build = makeCicdCommand(
  "build",
  "validate package.json and convex.json, typecheck the Convex functions, and write package.schema.json; the push itself happens in deploy",
  function* () {
    yield* validateBuildTarget();
    const rootDir = yield* packageRootDir;
    const packageJson = yield* buildPackageManifest({
      rootDir,
      schema: PackageJsonSchema,
      maybeJsonSchema: Option.none(),
    });
    yield* (yield* backendModules.ClientPackage).checkPublishable(packageJson);
    yield* (yield* backendModules.ConvexCli).typecheckFunctions();
    yield* Effect.log("Build complete");
  },
);

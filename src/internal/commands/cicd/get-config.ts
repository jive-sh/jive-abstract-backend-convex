import { Effect, Option, Schema } from "effect";
import { makeCicdCommand } from "../../common/command";
import { backendModules } from "../../modules";
import { JivePackageConfig } from "../../public/manifest";

export const getConfig = makeCicdCommand(
  "get-config",
  "legacy fallback: print this package's validated jive config as JSON for the pipeline's context job",
  function* () {
    const { jive } = yield* (yield* backendModules.Package).load();
    if (Option.isNone(jive.cicd)) {
      return yield* Effect.fail(
        "jive.cicd is missing from package.json — get-config is only for packages using legacy jive.cicd config; migrated packages use jive:cicd:build:plan instead",
      );
    }
    process.stdout.write(`${JSON.stringify(Schema.encodeUnknownSync(JivePackageConfig)(jive))}\n`);
  },
);

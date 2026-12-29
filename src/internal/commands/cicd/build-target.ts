import { Effect, Option, Record } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { jobVariables } from "../../common/job-variables";

export const BUILD_TARGET_ENV_VAR_NAME = "JIVE_BUILD_TARGET";
export const BASE_BUILD_TARGET = "base";

/**
 * Validates `JIVE_BUILD_TARGET` for `build` and `audit`: unset and `"base"` are handled identically (and preserve
 * any pre-existing artifacts under `dist/`); unknown targets fail loudly.
 */
export function validateBuildTarget(): Effect.Effect<void, string> {
  return Effect.suspend(() => {
    const maybeTarget = Record.get(jobVariables(currentEnvironment()), BUILD_TARGET_ENV_VAR_NAME);
    if (Option.isNone(maybeTarget)) return Effect.void;
    const target = maybeTarget.value.trim();
    if (target === "" || target === BASE_BUILD_TARGET) return Effect.void;
    return Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected "${BASE_BUILD_TARGET}".`);
  });
}

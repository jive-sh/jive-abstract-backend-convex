import { Effect, Option, Record } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { jobVariables } from "../../common/job-variables";

export const BUILD_TARGET_ENV_VAR_NAME = "JIVE_BUILD_TARGET";
export const BASE_BUILD_TARGET = "base";

/** Validates an explicit `JIVE_BUILD_TARGET` value: empty and `"base"` are accepted; any other value fails loudly. */
export function validateBuildTargetValue(target: string): Effect.Effect<void, string> {
  const trimmed = target.trim();
  if (trimmed === "" || trimmed === BASE_BUILD_TARGET) return Effect.void;
  return Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${trimmed}". Expected "${BASE_BUILD_TARGET}".`);
}

/**
 * Validates `JIVE_BUILD_TARGET` for `build` and `audit`: unset and `"base"` are handled identically (and preserve
 * any pre-existing artifacts under `dist/`); unknown targets fail loudly.
 */
export function validateBuildTarget(): Effect.Effect<void, string> {
  return Effect.suspend(() => {
    const maybeTarget = Record.get(jobVariables(currentEnvironment()), BUILD_TARGET_ENV_VAR_NAME);
    return Option.isNone(maybeTarget) ? Effect.void : validateBuildTargetValue(maybeTarget.value);
  });
}

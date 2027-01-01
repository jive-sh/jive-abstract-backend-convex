import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS, type ProcessResult } from "jive-abstract-library";
import { join } from "node:path";
import { backendModules } from "../index";
import type { IJiveCli, OrganizationAction } from "./interface";

/**
 * Jive's command-line package a job runs when it has no `jive` of its own, as the shared pipeline's telemetry
 * does (`bunx @jive-sh/jive`): its `org <organization> on` signs in as the job with the job's ID token.
 */
export const JIVE_CLI_PACKAGE = "@jive-sh/jive";
/** How long one action may take before the deploy stops waiting for it. */
export const JIVE_CLI_TIMEOUT_MS = 10 * 60 * 1000;
/** The most of what the command printed on stderr that a failure quotes, from its end. */
const QUOTED_STDERR = 2000;
/** The most of what the command printed on stdout that a failure quotes when it was not JSON, from its start. */
const QUOTED_STDOUT = 300;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Why `command` exited non-zero, quoting the end of what it printed on stderr. */
const exitFailure = (command: string, { exitCode, stderr }: ProcessResult): string => {
  const said = stderr.trim();
  return `${command} exited with code ${exitCode}${said === "" ? " and said nothing" : `: ${said.length > QUOTED_STDERR ? `…${said.slice(-QUOTED_STDERR)}` : said}`}`;
};

export class JiveCliImpl extends implementing(backendModules.JiveCli).uses(OSPlatform, FileSystem.FileSystem) implements IJiveCli {
  /**
   * Whether this instance already ran `@jive-sh/jive` once on its own, so `bun x` has installed it. Its first run in a
   * fresh job also runs the package's install script, which prints to stdout ahead of the command's own answer.
   */
  private installedCli = false;

  *on(action: OrganizationAction): EffectGen<unknown, string> {
    const { OSPlatform: os } = this.dependencies;
    const fs = this.getDependency(FileSystem.FileSystem);
    const command = `jive org ${action.organization} on ${action.resource} ${action.action}`;
    // A `jive` the job has is the one it signed in with; else `@jive-sh/jive` via `bun x`, as the pipeline's telemetry runs it.
    const maybeJive = yield* os.findExecutable("jive");
    if (Option.isNone(maybeJive)) yield* this.installCli();
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const folder = yield* pipe(
          fs.makeTempDirectoryScoped({ prefix: "jive-backend-convex-" }),
          Effect.mapError((e) => `Cannot make a folder for ${command}'s input: ${e.message}`),
        );
        const inputFile = join(folder, "input.json");
        yield* pipe(
          fs.writeFileString(inputFile, JSON.stringify(action.input)),
          Effect.mapError((e) => `Cannot write ${command}'s input: ${e.message}`),
        );
        const args = ["org", action.organization, "on", action.resource, action.action, "--input", `@${inputFile}`];
        const result = yield* os.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          ...Option.match(maybeJive, {
            onNone: () => ({ command: "bun", args: ["x", JIVE_CLI_PACKAGE, ...args] }),
            onSome: (jive) => ({ command: jive, args }),
          }),
          maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
        });
        if (result.exitCode !== 0) return yield* Effect.fail(exitFailure(command, result));
        return yield* pipe(
          decodeJson(result.stdout),
          Effect.mapError(() => {
            const printed = result.stdout.trim();
            return `${command} printed something other than JSON on stdout: ${printed === "" ? "nothing" : printed.length > QUOTED_STDOUT ? `${printed.slice(0, QUOTED_STDOUT)}…` : printed}`;
          }),
        );
      }),
    );
  }

  /** Has `bun x` install `@jive-sh/jive`, once per instance, so what its install script prints never reaches an action's stdout. */
  private *installCli(): EffectGen<void, string> {
    if (this.installedCli) return;
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["x", JIVE_CLI_PACKAGE, "--version"],
      maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
    });
    if (result.exitCode !== 0) return yield* Effect.fail(exitFailure(`bun x ${JIVE_CLI_PACKAGE} --version`, result));
    this.installedCli = true;
  }
}

import { Effect, Option, Redacted, Stream, pipe } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { implementing, type EffectGen } from "effective-modules";
import { backendModules } from "../index";
import type { IConvexCli } from "./interface";

interface ToolRun {
  /** What the run does, for error messages, e.g. `push the Convex functions`. */
  readonly purpose: string;
  readonly tool: "convex" | "tsc";
  readonly args: ReadonlyArray<string>;
  /** The key a `convex` command reaches its deployment with; none for a command that reaches no deployment. */
  readonly maybeDeployKey: Option.Option<Redacted.Redacted<string>>;
}

/**
 * Runs a tool from the package's own node_modules. Its output goes to stderr: two hooks' stdout is parsed by
 * the pipeline, and a tool's progress must never land in it. CONVEX_DEPLOY_KEY reaches only this child.
 */
function childProcess({ tool, args, maybeDeployKey }: ToolRun) {
  return ChildProcess.make("bunx", [tool, ...args], {
    extendEnv: true,
    env: Option.match(maybeDeployKey, { onNone: () => ({}), onSome: (deployKey) => ({ CONVEX_DEPLOY_KEY: Redacted.value(deployKey) }) }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
}

export class ConvexCliImpl extends implementing(backendModules.ConvexCli).uses(ChildProcessSpawner.ChildProcessSpawner) implements IConvexCli {
  *typecheckFunctions(): EffectGen<void, string> {
    yield* this.runTool({ purpose: "typecheck the Convex functions", tool: "tsc", args: ["--noEmit", "-p", "convex"], maybeDeployKey: Option.none() });
  }

  *deploy(input: { readonly deployKey: Redacted.Redacted<string>; readonly message: string }): EffectGen<void, string> {
    yield* this.runTool({
      purpose: "push the Convex functions",
      tool: "convex",
      args: ["deploy", "--yes", "--message", input.message],
      maybeDeployKey: Option.some(input.deployKey),
    });
  }

  *run(input: {
    readonly deployKey: Redacted.Redacted<string>;
    readonly functionName: string;
    readonly args: Record<string, string>;
  }): EffectGen<void, string> {
    yield* this.runTool({
      purpose: `run ${input.functionName}`,
      tool: "convex",
      args: ["run", input.functionName, JSON.stringify(input.args)],
      maybeDeployKey: Option.some(input.deployKey),
    });
  }

  *dev(input: { readonly rootDir: string; readonly args: ReadonlyArray<string> }): EffectGen<void, string> {
    const spawner = this.getDependency(ChildProcessSpawner.ChildProcessSpawner);
    const exitCode = yield* pipe(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("bunx", ["convex", "dev", ...input.args], {
              cwd: input.rootDir,
              detached: false,
              extendEnv: true,
              stdin: "inherit",
              stdout: "inherit",
              stderr: "inherit",
            }),
          );
          return yield* handle.exitCode;
        }),
      ),
      Effect.mapError((e) => `Could not run \`convex dev\`: ${e.message}`),
    );
    if (exitCode !== 0) return yield* Effect.fail(`Could not run \`convex dev\`: \`bunx convex dev\` exited with code ${exitCode}`);
  }

  private *runTool(run: ToolRun): EffectGen<void, string> {
    const spawner = this.getDependency(ChildProcessSpawner.ChildProcessSpawner);
    const exitCode = yield* pipe(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(childProcess(run));
          const [code] = yield* Effect.all(
            [
              handle.exitCode,
              Stream.runForEach(handle.stdout, (chunk) =>
                Effect.sync(() => {
                  process.stderr.write(chunk);
                }),
              ),
            ],
            { concurrency: 2 },
          );
          return code;
        }),
      ),
      Effect.mapError((e) => `Could not ${run.purpose}: ${e.message}`),
    );
    if (exitCode !== 0) return yield* Effect.fail(`Could not ${run.purpose}: \`bunx ${run.tool}\` exited with code ${exitCode}`);
  }
}

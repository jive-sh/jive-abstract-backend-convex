import { describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { COMPLETE_MANIFEST, EMPTY_ENVIRONMENT, manifestText } from "../../public/manifest-text.test";
import { jobVariables, type JobVariables } from "../../common/job-variables";
import { PackageJsonSchema, type EnvironmentVariable } from "../../public/manifest";
import { ConvexDeploymentApiImpl } from "../convex-deployment-api/impl";
import type { ConvexDeployment } from "../convex-management-api/interface";
import { backendModules } from "../index";
import { EnvironmentVariablesImpl } from "./impl";

/** `fromSecret` against a fake deployment: what is written, and what is left. */

const DEPLOYMENT: ConvexDeployment = { name: "happy-otter-123", cloudUrl: "https://happy-otter-123.convex.cloud" };

function apply(input: {
  readonly current: ReadonlyMap<string, string>;
  readonly declared: Readonly<Record<string, EnvironmentVariable>>;
  readonly secrets: JobVariables;
}) {
  const written: Array<ReadonlyMap<string, string>> = [];
  const layer = pipe(
    EnvironmentVariablesImpl.Layer,
    Layer.provideMerge(
      ConvexDeploymentApiImpl.mockLayer({
        *listEnvironmentVariables() {
          return input.current;
        },
        *setEnvironmentVariables(_deployment, variables) {
          written.push(variables);
        },
      }),
    ),
  );
  return Effect.runPromiseExit(
    pipe(
      effunct(function* () {
        yield* (yield* backendModules.EnvironmentVariables).apply({ deployment: DEPLOYMENT, declared: input.declared, secrets: input.secrets });
      })(),
      Effect.provide(layer),
    ),
  ).then((exit) => ({ exit, written }));
}

describe("fromSecret", () => {
  test("writes the secret's value when the deployment lacks it", async () => {
    const { exit, written } = await apply({
      current: new Map(),
      declared: { CONVEX_TEAM_ACCESS_TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: jobVariables({ CONVEX_TEAM_ACCESS_TOKEN: "team-token" }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(written).toEqual([new Map([["CONVEX_TEAM_ACCESS_TOKEN", "team-token"]])]);
  });

  test("writes nothing when the deployment already holds the same value", async () => {
    const { exit, written } = await apply({
      current: new Map([["CONVEX_TEAM_ACCESS_TOKEN", "team-token"]]),
      declared: { CONVEX_TEAM_ACCESS_TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: jobVariables({ CONVEX_TEAM_ACCESS_TOKEN: "team-token" }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(written).toEqual([new Map()]);
  });

  test("fails, writing nothing, when the job lacks the secret", async () => {
    const { exit, written } = await apply({
      current: new Map(),
      declared: { TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: jobVariables({}),
    });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(written).toEqual([]);
  });
});

describe("the manifest", () => {
  const decode = (requiredSecrets: ReadonlyArray<string>) =>
    Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(
      manifestText({
        ...COMPLETE_MANIFEST,
        requiredSecrets,
        backend: {
          ...COMPLETE_MANIFEST.backend,
          environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, environmentVariables: { TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } } } }),
        },
      }),
    );

  test("accepts a fromSecret naming a listed secret", () => {
    expect(() => decode(["CONVEX_TEAM_ACCESS_TOKEN"])).not.toThrow();
  });

  test("refuses a fromSecret naming a secret requiredSecrets does not list", () => {
    expect(() => decode(["CONVEX_DEPLOY_KEY"])).toThrow(/must list/);
  });
});

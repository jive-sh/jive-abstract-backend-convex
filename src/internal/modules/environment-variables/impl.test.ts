import { describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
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
  readonly secrets: Readonly<Record<string, string | undefined>>;
}) {
  const written: Array<ReadonlyMap<string, string>> = [];
  const layer = pipe(
    EnvironmentVariablesImpl.Layer,
    Layer.provideMerge(ConvexDeploymentApiImpl.mockLayer({
      *listEnvironmentVariables() { return input.current; },
      *setEnvironmentVariables(_deployment, variables) { written.push(variables); },
    })),
  );
  return Effect.runPromiseExit(pipe(
    effunct(function* () {
      yield* (yield* backendModules.EnvironmentVariables).apply({ deployment: DEPLOYMENT, declared: input.declared, secrets: input.secrets });
    })(),
    Effect.provide(layer),
  )).then((exit) => ({ exit, written }));
}

describe("fromSecret", () => {
  test("writes the secret's value when the deployment lacks it", async () => {
    const { exit, written } = await apply({
      current: new Map(),
      declared: { CONVEX_TEAM_ACCESS_TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: { CONVEX_TEAM_ACCESS_TOKEN: "team-token" },
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([...written[0]!]).toEqual([["CONVEX_TEAM_ACCESS_TOKEN", "team-token"]]);
  });

  test("writes nothing when the deployment already holds the same value", async () => {
    const { exit, written } = await apply({
      current: new Map([["CONVEX_TEAM_ACCESS_TOKEN", "team-token"]]),
      declared: { CONVEX_TEAM_ACCESS_TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: { CONVEX_TEAM_ACCESS_TOKEN: "team-token" },
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(written[0]!.size).toBe(0);
  });

  test("fails, writing nothing, when the job lacks the secret", async () => {
    const { exit, written } = await apply({
      current: new Map(),
      declared: { TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } },
      secrets: {},
    });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(written).toEqual([]);
  });
});

describe("the manifest", () => {
  const manifest = (requiredSecrets: ReadonlyArray<string>) => ({
    $schema: "./package.schema.json",
    name: "@jive-sh/server",
    version: "0.1.0",
    license: "MIT",
    scripts: Object.fromEntries([
      "jive:cicd:get-config", "jive:cicd:build", "jive:cicd:audit", "jive:cicd:deploy:plan", "jive:cicd:upload-artifacts", "jive:cicd:deploy",
    ].map((hook) => [hook, "x"])),
    jive: {
      cicd: {
        deploy: { verb: "Deploy to", branches: { main: ["latest"] }, previews: false, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets,
      },
      "backend-convex": {
        team: 551884,
        project: "jive-server",
        clientPackageName: "@jive-sh/server-client",
        region: "aws-us-east-1",
        environments: { latest: { environmentVariables: { TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } }, customDomains: [] } },
        afterDeploy: null,
        provisionWithJive: null,
      },
    },
  });

  test("accepts a fromSecret naming a listed secret", () => {
    expect(() => Schema.decodeUnknownSync(PackageJsonSchema)(manifest(["CONVEX_TEAM_ACCESS_TOKEN"]))).not.toThrow();
  });

  test("refuses a fromSecret naming a secret requiredSecrets does not list", () => {
    expect(() => Schema.decodeUnknownSync(PackageJsonSchema)(manifest(["CONVEX_DEPLOY_KEY"]))).toThrow(/must list/);
  });
});

import { describe, expect, test } from "bun:test";
import { Array as Arr, Option, Record, Schema } from "effect";
import { BuildPlan, PACKAGE_SCHEMA_FILE, UnifiedDeployPlan, previewBranchTag, renderPackageSchema } from "jive-abstract-library";
import {
  CONVEX,
  DEPLOYING,
  DEPLOYMENT,
  DEPLOY_KEY,
  DEPLOY_KEY_DEPLOY,
  LATEST,
  MANAGEMENT,
  SHA,
  TEAM_TOKEN_DEPLOY,
  TEAM_TOKEN_JOB,
  contextFor,
  filesOf,
} from "./hook-scenarios";
import { PackageJsonSchema } from "../src/internal/public/manifest";
import {
  COMPLETE_MANIFEST,
  COMPLETE_PLAN_MANIFEST,
  EMPTY_ENVIRONMENT,
  planManifestText,
  type ManifestText,
  type PlanManifestText,
} from "../src/internal/public/manifest-text.test";
import { EMPTY_DOMAIN_HOST, type FakeJiveState } from "./fake-jive";
import { withHookRun, type HookInput, type Reply } from "./run-hook";

/**
 * What each hook but `audit` (test/audit.test.ts) does, as the pipeline sees it: every request and command in order, with
 * its credentials and body, what reaches stdout and stderr, and where a run stops when a step fails.
 */

const TIMEOUT_MS = 180_000;

const refused: Reply = { status: 403, body: '{"code":"Forbidden","message":"no"}' };
const REFUSED = 'Convex answered 403: {"code":"Forbidden","message":"no"}';
const ok = (body: object): Reply => ({ status: 200, body: JSON.stringify(body) });

const withConvex = (input: HookInput, answers: HookInput["convex"]): HookInput => ({ ...input, convex: { ...input.convex, ...answers } });
const withCommand = (input: HookInput, matching: string, exitCode: number, stderr: string): HookInput => ({
  ...input,
  commands: [{ matching, result: { exitCode, stdout: "", stderr } }, ...input.commands],
});
const withEnvironment = (input: HookInput, environment: object): HookInput => ({
  ...input,
  files: filesOf({ ...DEPLOYING, backend: { ...DEPLOYING.backend, environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, ...environment } }) } }),
});

/** The package's files with a module of its own, which the client passes on. */
const exportingFrom = (path: string, source: string, manifest: ManifestText): HookInput["files"] => ({
  ...filesOf({ ...manifest, backend: { ...manifest.backend, clientExports: JSON.stringify({ file: path }) } }),
  [path]: source,
});

const TEAM = '{"CONVEX_TEAM_ACCESS_TOKEN":"team-token"}';
const MINTED = '{"CONVEX_DEPLOY_KEY":"minted-key","CONVEX_TEAM_ACCESS_TOKEN":"team-token"}';
const KEY = `{"CONVEX_DEPLOY_KEY":"${DEPLOY_KEY}"}`;
const KEY_NAME = "jive example/server a1b2c3d4e5f6 <time>";

const viewed = (credentials: string) => `["bunx","npm@^11.5.1","view","@example/server-client@0.1.0","version","--json"] ${credentials}`;
const pushed = (credentials: string) => `["bunx","convex","deploy","--yes","--message","example/server@${SHA}"] ${credentials}`;
const ran = (credentials: string) =>
  `["bunx","convex","run","deploys:record","{\\"sourceCommitSha\\":\\"${SHA}\\",\\"environment\\":\\"latest\\"}"] ${credentials}`;
const publishes = (credentials: string) => [
  `["bunx","npm@^11.5.1","--version"] ${credentials}`,
  `["bunx","npm@^11.5.1","pack","<package>/dist/client","--pack-destination","<package>/dist","--ignore-scripts","--cache","<cache>","--loglevel","error","--json"] ${credentials}`,
  `["bunx","npm@^11.5.1","publish","<package>/dist/client.tgz","--tag","latest","--access","public"] ${credentials}`,
];

const FIND_PROJECT = `GET ${MANAGEMENT}/teams/551884/projects/example`;
const LIST_DEPLOYMENTS = `GET ${MANAGEMENT}/projects/7/list_deployments`;
const CREATE_KEY = `POST ${MANAGEMENT}/deployments/happy-otter-123/create_deploy_key`;
const DELETE_KEY = `POST ${MANAGEMENT}/deployments/happy-otter-123/delete_deploy_key`;
const CUSTOM_DOMAINS = `GET ${MANAGEMENT}/deployments/happy-otter-123/custom_domains`;
const LIST_VARIABLES = `GET ${DEPLOYMENT}/list_environment_variables`;
const SET_VARIABLES = `POST ${DEPLOYMENT}/update_environment_variables`;
const CANONICAL_URLS = `GET ${DEPLOYMENT}/get_canonical_urls`;
const SET_CANONICAL_URL = `POST ${DEPLOYMENT}/update_canonical_url`;
const URL_FOR_KEY = "POST https://api.convex.dev/api/deployment/url_for_key";
const OWNER_FOR_KEY = "POST https://api.convex.dev/api/deployment/team_and_project_for_key";

const CREATED_KEY = `${CREATE_KEY} (Bearer team-token) {"name":"${KEY_NAME}","expiresAt":<time>,"allowedActions":["deployment:deploy","deployment:functions:runInternalQueries","deployment:functions:runInternalMutations","deployment:functions:runInternalActions"]}`;
const DELETED_KEY = `${DELETE_KEY} (Bearer team-token) {"id":"${KEY_NAME}"}`;
const GREETING = '{"changes":[{"name":"GREETING","value":"hello"}]}';

const TEAM_TOKEN_CALLS = [
  viewed(TEAM),
  `${FIND_PROJECT} (Bearer team-token)`,
  `${LIST_DEPLOYMENTS} (Bearer team-token)`,
  `${LIST_VARIABLES} (Convex team-token)`,
  `${SET_VARIABLES} (Convex team-token) ${GREETING}`,
  CREATED_KEY,
  pushed(MINTED),
  ran(MINTED),
  DELETED_KEY,
  `${CUSTOM_DOMAINS} (Bearer team-token)`,
  `${CUSTOM_DOMAINS} (Bearer team-token)`,
  `${CANONICAL_URLS} (Convex team-token)`,
  `${CANONICAL_URLS} (Convex team-token)`,
  ...publishes(TEAM),
];

const DEPLOY_KEY_CALLS = [
  viewed(KEY),
  `${URL_FOR_KEY} (no authorization) {"deployKey":"${DEPLOY_KEY}"}`,
  `${OWNER_FOR_KEY} (no authorization) {"deployKey":"${DEPLOY_KEY}"}`,
  `${LIST_VARIABLES} (Convex ${DEPLOY_KEY})`,
  `${SET_VARIABLES} (Convex ${DEPLOY_KEY}) ${GREETING}`,
  pushed(KEY),
  ran(KEY),
  `${CANONICAL_URLS} (Convex ${DEPLOY_KEY})`,
  ...publishes(KEY),
];

describe("deploy", () => {
  test.concurrent(
    "with a team access token",
    () =>
      withHookRun(TEAM_TOKEN_DEPLOY, (run) => {
        expect(run.calls).toEqual(TEAM_TOKEN_CALLS);
        expect(run.stdout).toBe("");
        expect(run.stderr).toBe(
          [
            "@example/server-client@0.1.0 is not on npm's registry yet, so it is published",
            'Convex project "example" exists (id 7)',
            'latest deploys to deployment "latest" of project "example"',
            'Using deployment "latest": happy-otter-123',
            "Environment variables on happy-otter-123:",
            "  GREETING: setting",
            "Running deploys:record",
            'Publishing the client @example/server-client@0.1.0 under "latest" (Convex URL https://happy-otter-123.convex.cloud)',
            "Packing 0.1.0",
            "Publishing 0.1.0 under latest",
            "Published 0.1.0",
            "Deployed @example/server to latest: https://happy-otter-123.convex.cloud",
            "",
          ].join("\n"),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "with a production deploy key",
    () =>
      withHookRun(DEPLOY_KEY_DEPLOY, (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS);
        expect(run.stdout).toBe("");
        expect(run.stderr).toBe(
          [
            "@example/server-client@0.1.0 is not on npm's registry yet, so it is published",
            'latest deploys to happy-otter-123 (deployment "latest" of project "example"), the deployment CONVEX_DEPLOY_KEY names',
            "Environment variables on happy-otter-123:",
            "  GREETING: setting",
            "Running deploys:record",
            "Custom domains: none declared, and CONVEX_DEPLOY_KEY cannot list any others; canonical URLs are left as they are",
            'Publishing the client @example/server-client@0.1.0 under "latest" (Convex URL https://happy-otter-123.convex.cloud)',
            "Packing 0.1.0",
            "Publishing 0.1.0 under latest",
            "Published 0.1.0",
            "Deployed @example/server to latest: https://happy-otter-123.convex.cloud",
            "",
          ].join("\n"),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "publishes the client of a private backend as any other's, since the manifest names it for that",
    () => {
      const backend = { ...DEPLOYING, requiredSecrets: ["CONVEX_DEPLOY_KEY"], fields: { ...DEPLOYING.fields, private: "true" } };
      return withHookRun({ ...DEPLOY_KEY_DEPLOY, files: filesOf(backend) }, async (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS);
        expect(await run.read("dist/client/package.json")).not.toContain("private");
        expect(run.exitCode).toBe(0);
      });
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "runs nothing after the push when the manifest names no function",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, files: filesOf({ ...COMPLETE_MANIFEST, requiredSecrets: ["CONVEX_DEPLOY_KEY"] }) }, (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS.filter((call) => !call.startsWith(SET_VARIABLES) && call !== ran(KEY)));
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "deploys the functions and leaves the client alone when its version is already published",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, commands: [{ matching: " view ", result: { exitCode: 0, stdout: '"0.1.0"', stderr: "" } }] }, (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS.slice(0, -3));
        expect(run.stderr).toContain("Not publishing the client: this environment's version is already on the registry, and callers keep using it\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "creates the project and the deployment when Convex has neither",
    () =>
      withHookRun(
        withConvex(TEAM_TOKEN_DEPLOY, {
          [FIND_PROJECT]: { status: 404, body: "" },
          [`POST ${MANAGEMENT}/teams/551884/create_project`]: ok({ id: 7, slug: "example" }),
          [LIST_DEPLOYMENTS]: ok([]),
          [`POST ${MANAGEMENT}/projects/7/create_deployment`]: ok({
            name: "happy-otter-123",
            deploymentType: "prod",
            reference: "latest",
            deploymentUrl: "https://happy-otter-123.convex.cloud",
            kind: "cloud",
          }),
        }),
        (run) => {
          expect(run.calls).toEqual([
            ...TEAM_TOKEN_CALLS.slice(0, 2),
            `POST ${MANAGEMENT}/teams/551884/create_project (Bearer team-token) {"projectName":"example"}`,
            `${LIST_DEPLOYMENTS} (Bearer team-token)`,
            `POST ${MANAGEMENT}/projects/7/create_deployment (Bearer team-token) {"type":"prod","reference":"latest","region":"aws-us-east-1"}`,
            ...TEAM_TOKEN_CALLS.slice(3),
          ]);
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "goes on when the minted key cannot be deleted, since it expires on its own",
    () =>
      withHookRun(withConvex(TEAM_TOKEN_DEPLOY, { [DELETE_KEY]: refused }), (run) => {
        expect(run.calls).toEqual(TEAM_TOKEN_CALLS);
        expect(run.stderr).toContain(`Could not delete deploy key "${KEY_NAME}"; it expires on its own: `);
        expect(run.stderr).toContain("Convex answered 403");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );
});

/** Each step of a deploy failing: what had run by then, and the reason the hook ends with. */
const failures: ReadonlyArray<{ readonly name: string; readonly input: HookInput; readonly calls: ReadonlyArray<string>; readonly problem: string }> = [
  {
    name: "npm cannot say whether the client is published",
    input: withCommand(TEAM_TOKEN_DEPLOY, " view ", 1, "npm error code E500"),
    calls: TEAM_TOKEN_CALLS.slice(0, 1),
    problem: "npm view failed for @example/server-client@0.1.0:\nnpm error code E500",
  },
  {
    name: "Convex refuses the project lookup",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [FIND_PROJECT]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 2),
    problem: `Could not look up project "example" in team 551884: ${REFUSED}`,
  },
  {
    name: "Convex answers the project lookup with something that is not JSON",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [FIND_PROJECT]: { status: 200, body: "<h1>Convex</h1>" } }),
    calls: TEAM_TOKEN_CALLS.slice(0, 2),
    problem: 'Could not look up project "example" in team 551884: Convex\'s reply is not JSON: <h1>Convex</h1>',
  },
  {
    name: "Convex answers the project lookup with null",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [FIND_PROJECT]: { status: 200, body: "null" } }),
    calls: TEAM_TOKEN_CALLS.slice(0, 2),
    problem: 'Could not look up project "example" in team 551884: Convex\'s reply has an unexpected shape:\nExpected object',
  },
  {
    name: "Convex creates the project under another slug",
    input: withConvex(TEAM_TOKEN_DEPLOY, {
      [FIND_PROJECT]: { status: 404, body: "" },
      [`POST ${MANAGEMENT}/teams/551884/create_project`]: ok({ id: 8, slug: "example-2" }),
    }),
    calls: [...TEAM_TOKEN_CALLS.slice(0, 2), `POST ${MANAGEMENT}/teams/551884/create_project (Bearer team-token) {"projectName":"example"}`],
    problem:
      'Convex created project "example" with slug "example-2" (id 8), so later deploys would not find it. ' +
      'Set jive.backend-convex.project to "example-2" or delete that project and choose another name.',
  },
  {
    name: "the deployments' list answers 404, which is not an empty list",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [LIST_DEPLOYMENTS]: { status: 404, body: "gone" } }),
    calls: TEAM_TOKEN_CALLS.slice(0, 3),
    problem: 'Could not list the deployments of project "example": Convex answered 404: gone',
  },
  {
    name: "the variables cannot be read",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [LIST_VARIABLES]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 4),
    problem:
      `Could not list the environment variables of happy-otter-123: ${REFUSED}\n` +
      "Stopping: without the current list, whether a generate-once key already exists is unknown, and replacing one in use is unrecoverable.",
  },
  {
    name: "the variables cannot be set",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [SET_VARIABLES]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 5),
    problem: `Could not set GREETING on happy-otter-123: ${REFUSED}`,
  },
  {
    name: "no deploy key can be minted",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [CREATE_KEY]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 6),
    problem: `Could not create deploy key "${KEY_NAME}" for happy-otter-123: ${REFUSED}`,
  },
  {
    name: "the push fails, after which the minted key is still deleted",
    input: withCommand(TEAM_TOKEN_DEPLOY, "convex deploy", 3, "push refused\n"),
    calls: [...TEAM_TOKEN_CALLS.slice(0, 7), DELETED_KEY],
    problem: "Could not push the Convex functions: `bunx convex` exited with code 3",
  },
  {
    name: "the function after the push fails, after which the minted key is still deleted",
    input: withCommand(TEAM_TOKEN_DEPLOY, "convex run", 1, "function threw\n"),
    calls: [...TEAM_TOKEN_CALLS.slice(0, 8), DELETED_KEY],
    problem: "Could not run deploys:record: `bunx convex` exited with code 1",
  },
  {
    name: "the custom domains cannot be listed",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [CUSTOM_DOMAINS]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 10),
    problem: `Could not list the custom domains of happy-otter-123: ${REFUSED}`,
  },
  {
    name: "the canonical URLs cannot be read",
    input: withConvex(TEAM_TOKEN_DEPLOY, { [CANONICAL_URLS]: refused }),
    calls: TEAM_TOKEN_CALLS.slice(0, 12),
    problem: `Could not read the canonical URLs of happy-otter-123: ${REFUSED}`,
  },
  {
    name: "npm itself cannot be resolved",
    input: withCommand(TEAM_TOKEN_DEPLOY, " --version", 1, "no npm"),
    calls: TEAM_TOKEN_CALLS.slice(0, 14),
    problem: "Cannot resolve npm@^11.5.1:\nno npm",
  },
  {
    name: "npm cannot pack the client",
    input: withCommand(TEAM_TOKEN_DEPLOY, " pack ", 1, "npm error pack"),
    calls: TEAM_TOKEN_CALLS.slice(0, 15),
    problem: "npm pack failed for <package>/dist/client:\nnpm error pack",
  },
  {
    name: "npm refuses the publish",
    input: withCommand(TEAM_TOKEN_DEPLOY, " publish ", 1, "npm error E403\n"),
    calls: TEAM_TOKEN_CALLS,
    problem: "npm publish failed for <package>/dist/client.tgz with exit code 1",
  },
  {
    name: "Convex does not know the deploy key",
    input: withConvex(DEPLOY_KEY_DEPLOY, { [URL_FOR_KEY]: { status: 401, body: "bad key" } }),
    calls: DEPLOY_KEY_CALLS.slice(0, 2),
    problem: "Could not ask Convex which deployment CONVEX_DEPLOY_KEY names (deployment/url_for_key): Convex answered 401: bad key",
  },
  {
    name: "the deploy key's deployment has no reference",
    input: withConvex(DEPLOY_KEY_DEPLOY, { [OWNER_FOR_KEY]: { status: 200, body: '{"teamId":551884,"project":"example","reference":null}' } }),
    calls: DEPLOY_KEY_CALLS.slice(0, 3),
    problem:
      'CONVEX_DEPLOY_KEY names deployment happy-otter-123, which is not latest\'s: it has reference "(none)", not "latest". ' +
      'Use the production deploy key of the deployment jive.backend-convex describes, or set that deployment\'s reference to "latest" ' +
      "(a project's default production deployment has reference \"production\"; the Management API's PATCH /v1/deployments/happy-otter-123 changes it).",
  },
  {
    name: "the deploy key belongs to another team's project",
    input: withConvex(DEPLOY_KEY_DEPLOY, { [OWNER_FOR_KEY]: ok({ teamId: 1, project: "other" }) }),
    calls: DEPLOY_KEY_CALLS.slice(0, 3),
    problem:
      'CONVEX_DEPLOY_KEY names deployment happy-otter-123, which is not latest\'s: it has team 1, not 551884, project "other", not "example", reference "(none)", not "latest". ' +
      'Use the production deploy key of the deployment jive.backend-convex describes, or set that deployment\'s reference to "latest" ' +
      "(a project's default production deployment has reference \"production\"; the Management API's PATCH /v1/deployments/happy-otter-123 changes it).",
  },
  {
    name: "the push with a deploy key fails",
    input: withCommand(DEPLOY_KEY_DEPLOY, "convex deploy", 1, "push refused\n"),
    calls: DEPLOY_KEY_CALLS.slice(0, 6),
    problem: "Could not push the Convex functions: `bunx convex` exited with code 1",
  },
  {
    name: "the function after a push with a deploy key fails",
    input: withCommand(DEPLOY_KEY_DEPLOY, "convex run", 1, "function threw\n"),
    calls: DEPLOY_KEY_CALLS.slice(0, 7),
    problem: "Could not run deploys:record: `bunx convex` exited with code 1",
  },
  {
    name: "the job has no credential",
    input: { ...TEAM_TOKEN_DEPLOY, environment: Record.remove(TEAM_TOKEN_JOB, "CONVEX_TEAM_ACCESS_TOKEN") },
    calls: [viewed("{}")],
    problem:
      "CONVEX_TEAM_ACCESS_TOKEN is not set. It is a Convex team access token (Convex dashboard, team settings), stored as a repository secret and listed in jive.cicd.requiredSecrets.",
  },
  {
    name: "the job's credential is an empty string",
    input: { ...DEPLOY_KEY_DEPLOY, environment: { ...DEPLOY_KEY_DEPLOY.environment, CONVEX_DEPLOY_KEY: "" } },
    calls: [viewed('{"CONVEX_DEPLOY_KEY":""}')],
    problem:
      "CONVEX_DEPLOY_KEY is not set. It is a production deploy key (Convex dashboard, the deployment's settings), stored as a repository secret and listed in jive.cicd.requiredSecrets.",
  },
  {
    name: "the job has both credentials",
    input: { ...DEPLOY_KEY_DEPLOY, environment: { ...DEPLOY_KEY_DEPLOY.environment, CONVEX_TEAM_ACCESS_TOKEN: "team-token" } },
    calls: [viewed(`{"CONVEX_DEPLOY_KEY":"${DEPLOY_KEY}","CONVEX_TEAM_ACCESS_TOKEN":"team-token"}`)],
    problem:
      "Both CONVEX_TEAM_ACCESS_TOKEN and CONVEX_DEPLOY_KEY are set. This package deploys with CONVEX_DEPLOY_KEY, its jive.cicd.requiredSecrets says; unset CONVEX_TEAM_ACCESS_TOKEN so which credential acts is not a guess.",
  },
  {
    name: "the deploy key is not a production one",
    input: { ...DEPLOY_KEY_DEPLOY, environment: { ...DEPLOY_KEY_DEPLOY.environment, CONVEX_DEPLOY_KEY: "dev:happy-otter-123|key-secret" } },
    calls: [viewed('{"CONVEX_DEPLOY_KEY":"dev:happy-otter-123|key-secret"}')],
    problem: 'CONVEX_DEPLOY_KEY is not a production deploy key (one starts "prod:<deployment-name>|"); dev and preview keys cannot deploy an environment.',
  },
  {
    name: "the pipeline deploys an environment the manifest does not have",
    input: { ...TEAM_TOKEN_DEPLOY, environment: { ...TEAM_TOKEN_JOB, JIVE_DEPLOY_ENVIRONMENT: "Staging" } },
    calls: ['["bunx","npm@^11.5.1","view","@example/server-client@0.1.0-Staging","version","--json"] {"CONVEX_TEAM_ACCESS_TOKEN":"team-token"}'],
    problem: 'jive.backend-convex.environments has no entry for "Staging"',
  },
];

describe("a deploy stops when", () => {
  for (const { name, input, calls, problem } of failures) {
    test.concurrent(
      name,
      () =>
        withHookRun(input, (run) => {
          expect(run.calls).toEqual(calls);
          expect(run.stderr).toEndWith(`✗ ${problem}\n`);
          expect(run.stdout).toBe("");
          expect(run.exitCode).toBe(1);
        }),
      TIMEOUT_MS,
    );
  }
});

describe("the variables a deploy sets", () => {
  const SECRET = { TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" } };
  const KEY_PAIR = { JWT_PRIVATE_KEY: { generateOnce: { type: "es256KeyPair", publicJwksVariable: "JWT_JWKS" } } };
  const setCalls = (calls: ReadonlyArray<string>) => calls.filter((call) => call.startsWith(SET_VARIABLES));

  test.concurrent(
    "a deploy secret's value, never logged",
    () =>
      withHookRun(withEnvironment(TEAM_TOKEN_DEPLOY, { environmentVariables: SECRET }), (run) => {
        expect(setCalls(run.calls)).toEqual([`${SET_VARIABLES} (Convex team-token) {"changes":[{"name":"TOKEN","value":"team-token"}]}`]);
        expect(run.stderr).toContain("  TOKEN: setting from CONVEX_TEAM_ACCESS_TOKEN\n");
        expect(run.stderr).not.toContain("team-token");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "nothing already on the deployment, and names what it does not own",
    () =>
      withHookRun(
        withConvex(
          withEnvironment(TEAM_TOKEN_DEPLOY, { environmentVariables: { ...SECRET, ...KEY_PAIR, GREETING: { value: "hello" }, REGION: { value: "new" } } }),
          {
            [LIST_VARIABLES]: ok({
              environmentVariables: { TOKEN: "team-token", JWT_PRIVATE_KEY: "a", JWT_JWKS: "b", GREETING: "hello", REGION: "old", BY_HAND: "c" },
            }),
          },
        ),
        (run) => {
          expect(setCalls(run.calls)).toEqual([`${SET_VARIABLES} (Convex team-token) {"changes":[{"name":"REGION","value":"new"}]}`]);
          expect(run.stderr).toContain(
            [
              "Environment variables on happy-otter-123:",
              "  TOKEN: unchanged (from CONVEX_TEAM_ACCESS_TOKEN)",
              "  JWT_PRIVATE_KEY, JWT_JWKS: already generated, leaving alone",
              "  GREETING: unchanged",
              "  REGION: updating",
              "  Not declared by this package, left alone: BY_HAND",
              "",
            ].join("\n"),
          );
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a new key pair, whose private half is never logged",
    () =>
      withHookRun(withEnvironment(TEAM_TOKEN_DEPLOY, { environmentVariables: KEY_PAIR }), (run) => {
        expect(setCalls(run.calls)).toEqual([
          expect.stringMatching(
            / \{"changes":\[\{"name":"JWT_PRIVATE_KEY","value":"\{\\"crv\\":\\"P-256\\",\\"d\\":\\"[\w-]+\\",\\"ext\\":true,\\"key_ops\\":\[\\"sign\\"\],\\"kty\\":\\"EC\\",\\"x\\":\\"[\w-]+\\",\\"y\\":\\"[\w-]+\\",\\"kid\\":\\"[\w-]+\\",\\"alg\\":\\"ES256\\"\}"\},\{"name":"JWT_JWKS","value":"data:text\/plain;charset=utf-8;base64,[A-Za-z0-9+/=]+"\}\]\}$/,
          ),
        ]);
        expect(run.stderr).toContain("  JWT_PRIVATE_KEY, JWT_JWKS: absent, generated. This deployment holds the only copy.\n");
        expect(run.stderr).not.toContain("P-256");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  const stops: ReadonlyArray<{
    readonly name: string;
    readonly variables: object;
    readonly present: object;
    readonly required: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly problem: string;
  }> = [
    {
      name: "a secret the job lacks",
      variables: { TOKEN: { fromSecret: "OTHER_SECRET" } },
      present: {},
      required: "OTHER_SECRET",
      environment: {},
      problem: "TOKEN comes from the secret OTHER_SECRET, which this job does not have",
    },
    {
      name: "a secret the job has as an empty string",
      variables: { TOKEN: { fromSecret: "OTHER_SECRET" } },
      present: {},
      required: "OTHER_SECRET",
      environment: { OTHER_SECRET: "" },
      problem: "TOKEN comes from the secret OTHER_SECRET, which this job does not have",
    },
    {
      name: "half of a key pair being there",
      variables: KEY_PAIR,
      present: { JWT_JWKS: "b" },
      required: "NPM_TOKEN",
      environment: {},
      problem:
        "JWT_JWKS exists on happy-otter-123 but JWT_PRIVATE_KEY does not. " +
        "They are generated together, so refusing to generate one half; restore or remove the other by hand.",
    },
  ];
  for (const { name, variables, present, required, environment, problem } of stops) {
    test.concurrent(
      `none, and pushes nothing, on ${name}`,
      () =>
        withHookRun(
          {
            ...withConvex(TEAM_TOKEN_DEPLOY, { [LIST_VARIABLES]: ok({ environmentVariables: present }) }),
            environment: { ...TEAM_TOKEN_JOB, ...environment },
            files: filesOf({
              ...DEPLOYING,
              requiredSecrets: ["CONVEX_TEAM_ACCESS_TOKEN", required],
              backend: { ...DEPLOYING.backend, environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, environmentVariables: variables } }) },
            }),
          },
          (run) => {
            expect(run.calls).toEqual(TEAM_TOKEN_CALLS.slice(0, 4));
            expect(run.stderr).toEndWith(`✗ ${problem}\n`);
            expect(run.exitCode).toBe(1);
          },
        ),
      TIMEOUT_MS,
    );
  }
});

describe("custom domains", () => {
  const CANONICAL = { domain: "api.example.com", destination: "convexCloud", canonical: true };
  const PLAIN = { domain: "http.example.com", destination: "convexSite", canonical: false };
  const APEX = { domain: "example.com", destination: "convexSite", canonical: true };
  const UNVERIFIED_WARNING =
    "api.example.com is not verified yet, so convexCloud keeps Convex's default URL. Its CNAME (api.example.com -> " +
    "convex.domains) and TXT (_convex_domains.api.example.com -> happy-otter-123) records are configured; the next " +
    "deploy after Convex verifies them makes it canonical.\n";
  const ADD_DOMAIN = `POST ${MANAGEMENT}/deployments/happy-otter-123/create_custom_domain`;
  const domainCalls = (calls: ReadonlyArray<string>) => calls.filter((call) => call.startsWith(ADD_DOMAIN) || call.startsWith(SET_CANONICAL_URL));
  const EXAMPLE_ZONE = { id: "example.com", name: "example.com", nameServers: ["ns1.cloudflare.com"] };
  const withDomainHost = (input: HookInput, domainHost: FakeJiveState): HookInput => ({ ...input, domainHost });
  const inputFlag = ["--input", expect.stringMatching(/^@.+[/\\]input\.json$/)];
  const getZoneCmd = ["org", "example", "on", "domain-host.zone", "get", ...inputFlag];
  const recordSetCmd = (action: string) => ["org", "example", "on", "domain-host.record-set", action, ...inputFlag];
  const deploying = withDomainHost(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [CANONICAL, PLAIN] }), {
    ...EMPTY_DOMAIN_HOST,
    zones: [EXAMPLE_ZONE],
  });

  test.concurrent(
    "adds a missing one, reconciles CNAME and TXT records, reports an undeclared one, and makes the verified canonical one the deployment's URL",
    () =>
      withHookRun(
        withConvex(deploying, {
          [CUSTOM_DOMAINS]: ok({
            domains: [
              { domain: "api.example.com", requestDestination: "convexCloud", verificationTime: 1 },
              { domain: "old.example.com", requestDestination: "convexSite" },
            ],
          }),
          [ADD_DOMAIN]: { status: 200, body: "" },
        }),
        (run) => {
          expect(domainCalls(run.calls)).toEqual([
            `${ADD_DOMAIN} (Bearer team-token) {"domain":"http.example.com","requestDestination":"convexSite"}`,
            `${SET_CANONICAL_URL} (Convex team-token) {"requestDestination":"convexCloud","url":"https://api.example.com"}`,
          ]);
          expect(run.domainHost().recordSets).toEqual([
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/txt",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "TXT",
              values: ["happy-otter-123"],
              ttlSeconds: Option.none(),
            },
            { id: "example.com/http/cname", zone: "example.com", name: "http", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.http/txt",
              zone: "example.com",
              name: "_convex_domains.http",
              type: "TXT",
              values: ["happy-otter-123"],
              ttlSeconds: Option.none(),
            },
          ]);
          expect(run.domainHost().calls.map(({ args }) => args)).toEqual([
            getZoneCmd,
            getZoneCmd,
            recordSetCmd("get"),
            recordSetCmd("create"),
            recordSetCmd("get"),
            recordSetCmd("create"),
            getZoneCmd,
            getZoneCmd,
            recordSetCmd("get"),
            recordSetCmd("create"),
            recordSetCmd("get"),
            recordSetCmd("create"),
          ]);
          expect(run.stderr).toContain("Adding custom domain http.example.com (convexSite)\n");
          expect(run.stderr).toContain("old.example.com (convexSite) is on happy-otter-123 but not declared; leaving it\n");
          expect(run.stderr).toContain("Setting the convexCloud canonical URL to https://api.example.com\n");
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  const unverified: ReadonlyArray<{ readonly name: string; readonly body: string }> = [
    { name: "without a verification time", body: '{"domain":"api.example.com","requestDestination":"convexCloud"}' },
    { name: "with a null verification time", body: '{"domain":"api.example.com","requestDestination":"convexCloud","verificationTime":null}' },
  ];
  for (const { name, body } of unverified) {
    test.concurrent(
      `reconciles DNS records and leaves the default URL while Convex reports the canonical one ${name}`,
      () =>
        withHookRun(
          withDomainHost(
            withConvex(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [CANONICAL] }), { [CUSTOM_DOMAINS]: { status: 200, body: `{"domains":[${body}]}` } }),
            { ...EMPTY_DOMAIN_HOST, zones: [EXAMPLE_ZONE] },
          ),
          (run) => {
            expect(domainCalls(run.calls)).toEqual([]);
            expect(run.domainHost().recordSets).toEqual([
              { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
              {
                id: "example.com/_convex_domains.api/txt",
                zone: "example.com",
                name: "_convex_domains.api",
                type: "TXT",
                values: ["happy-otter-123"],
                ttlSeconds: Option.none(),
              },
            ]);
            expect(run.stderr).toContain(UNVERIFIED_WARNING);
            expect(run.exitCode).toBe(0);
          },
        ),
      TIMEOUT_MS,
    );
  }

  test.concurrent(
    "suffix-walks past refused narrower zone to create subdomain records, and creates apex CNAME (@) and _convex_domains TXT records",
    async () => {
      await withHookRun(
        withDomainHost(
          withConvex(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [CANONICAL] }), {
            [CUSTOM_DOMAINS]: ok({ domains: [{ domain: "api.example.com", requestDestination: "convexCloud", verificationTime: 1 }] }),
          }),
          {
            ...EMPTY_DOMAIN_HOST,
            zones: [EXAMPLE_ZONE],
            refusals: { "domain-host.zone:get:api.example.com": 'Error: repository:1 has no grant of "read" on the zone "api.example.com"' },
          },
        ),
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.domainHost().calls.map(({ args }) => args)).toEqual([
            getZoneCmd,
            getZoneCmd,
            recordSetCmd("get"),
            recordSetCmd("create"),
            recordSetCmd("get"),
            recordSetCmd("create"),
          ]);
          expect(run.domainHost().recordSets).toEqual([
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/txt",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "TXT",
              values: ["happy-otter-123"],
              ttlSeconds: Option.none(),
            },
          ]);
        },
      );

      await withHookRun(
        withDomainHost(
          withConvex(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [APEX] }), {
            [CUSTOM_DOMAINS]: ok({ domains: [{ domain: "example.com", requestDestination: "convexSite", verificationTime: 1 }] }),
          }),
          { ...EMPTY_DOMAIN_HOST, zones: [EXAMPLE_ZONE] },
        ),
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.domainHost().calls.map(({ args }) => args)).toEqual([
            getZoneCmd,
            recordSetCmd("get"),
            recordSetCmd("create"),
            recordSetCmd("get"),
            recordSetCmd("create"),
          ]);
          expect(run.domainHost().recordSets).toEqual([
            { id: "example.com/@/cname", zone: "example.com", name: "@", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains/txt",
              zone: "example.com",
              name: "_convex_domains",
              type: "TXT",
              values: ["happy-otter-123"],
              ttlSeconds: Option.none(),
            },
          ]);
        },
      );
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "updates drifted CNAME and TXT record sets and performs an idempotent no-op when both already match",
    async () => {
      const base = withConvex(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [CANONICAL] }), {
        [CUSTOM_DOMAINS]: ok({ domains: [{ domain: "api.example.com", requestDestination: "convexCloud", verificationTime: 1 }] }),
      });

      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          recordSets: [
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["stale.example.net"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/txt",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "TXT",
              values: ["old-otter-999"],
              ttlSeconds: Option.none(),
            },
          ],
        }),
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.domainHost().calls.map(({ args }) => args)).toEqual([
            getZoneCmd,
            getZoneCmd,
            recordSetCmd("get"),
            recordSetCmd("update"),
            recordSetCmd("get"),
            recordSetCmd("update"),
          ]);
          expect(run.domainHost().recordSets).toEqual([
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/txt",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "TXT",
              values: ["happy-otter-123"],
              ttlSeconds: Option.none(),
            },
          ]);
        },
      );

      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          recordSets: [
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains."], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/txt",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "TXT",
              values: ['"happy-otter-123"'],
              ttlSeconds: Option.none(),
            },
          ],
        }),
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.domainHost().calls.map(({ args }) => args)).toEqual([getZoneCmd, getZoneCmd, recordSetCmd("get"), recordSetCmd("get")]);
        },
      );
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails deploy non-zero naming the exact record-set scope on DNS conflicts, missing permissions, and missing zones",
    async () => {
      const base = withConvex(withEnvironment(TEAM_TOKEN_DEPLOY, { customDomains: [CANONICAL] }), {
        [CUSTOM_DOMAINS]: ok({ domains: [{ domain: "api.example.com", requestDestination: "convexCloud", verificationTime: 1 }] }),
      });

      // CNAME conflict (existing A record at same hostname).
      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          recordSets: [{ id: "example.com/api/a", zone: "example.com", name: "api", type: "A", values: ["198.51.100.10"], ttlSeconds: Option.none() }],
        }),
        (run) => {
          expect(run.exitCode).toBe(1);
          expect(run.stderr).toContain('Cannot create DNS CNAME record set "example.com/api/cname"');
          expect(run.stderr).toContain('Conflicting A record set already exists at "api" in zone "example.com"');
          expect(domainCalls(run.calls)).toEqual([]);
        },
      );

      // TXT conflict (existing CNAME at _convex_domains.api).
      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          recordSets: [
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["convex.domains"], ttlSeconds: Option.none() },
            {
              id: "example.com/_convex_domains.api/cname",
              zone: "example.com",
              name: "_convex_domains.api",
              type: "CNAME",
              values: ["other.example.net"],
              ttlSeconds: Option.none(),
            },
          ],
        }),
        (run) => {
          expect(run.exitCode).toBe(1);
          expect(run.stderr).toContain('Cannot create DNS TXT record set "example.com/_convex_domains.api/txt"');
          expect(run.stderr).toContain('Conflicting CNAME record set already exists at "_convex_domains.api" in zone "example.com"');
          expect(domainCalls(run.calls)).toEqual([]);
        },
      );

      // Missing read permission on CNAME record set.
      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          refusals: {
            "domain-host.record-set:get:example.com/api/cname": 'Error: repository:1 has no grant of "read" on the recordSet "example.com/api/cname"',
          },
        }),
        (run) => {
          expect(run.exitCode).toBe(1);
          expect(run.stderr).toContain('domain-host.record-set get requires the "read" permission on "example.com/api/cname"');
          expect(domainCalls(run.calls)).toEqual([]);
        },
      );

      // Missing write permission on TXT record set create.
      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          refusals: {
            "domain-host.record-set:create:example.com/_convex_domains.api/txt":
              'Error: repository:1 has no grant of "write" on the recordSet "example.com/_convex_domains.api/txt"',
          },
        }),
        (run) => {
          expect(run.exitCode).toBe(1);
          expect(run.stderr).toContain('domain-host.record-set create requires the "write" permission on "example.com/_convex_domains.api/txt"');
          expect(domainCalls(run.calls)).toEqual([]);
        },
      );

      // Missing write permission on CNAME record set update.
      await withHookRun(
        withDomainHost(base, {
          ...EMPTY_DOMAIN_HOST,
          zones: [EXAMPLE_ZONE],
          recordSets: [
            { id: "example.com/api/cname", zone: "example.com", name: "api", type: "CNAME", values: ["stale.example.net"], ttlSeconds: Option.none() },
          ],
          refusals: {
            "domain-host.record-set:update:example.com/api/cname": 'Error: repository:1 has no grant of "write" on the recordSet "example.com/api/cname"',
          },
        }),
        (run) => {
          expect(run.exitCode).toBe(1);
          expect(run.stderr).toContain('domain-host.record-set update requires the "write" permission on "example.com/api/cname"');
          expect(domainCalls(run.calls)).toEqual([]);
        },
      );

      // Missing zone in domain-host.
      await withHookRun(withDomainHost(base, EMPTY_DOMAIN_HOST), (run) => {
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain('No DNS zone matching "api.example.com" was found in example\'s domain-host');
        expect(domainCalls(run.calls)).toEqual([]);
      });
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "goes back to Convex's default when the deployment's URL is a domain no longer canonical",
    () =>
      withHookRun(
        withConvex(TEAM_TOKEN_DEPLOY, {
          [CANONICAL_URLS]: ok({ convexCloudUrl: "https://api.example.com", convexSiteUrl: "https://happy-otter-123.convex.site" }),
        }),
        (run) => {
          expect(domainCalls(run.calls)).toEqual([`${SET_CANONICAL_URL} (Convex team-token) {"requestDestination":"convexCloud"}`]);
          expect(run.domainHost().calls).toEqual([]);
          expect(run.stderr).toContain("Setting the convexCloud canonical URL to Convex's default\n");
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops when a missing one cannot be added",
    () =>
      withHookRun(withConvex(deploying, { [ADD_DOMAIN]: refused }), (run) => {
        expect(run.domainHost().calls).toEqual([]);
        expect(run.stderr).toEndWith(`✗ Could not add custom domain api.example.com (convexCloud) to happy-otter-123: ${REFUSED}\n`);
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops when the canonical URL cannot be set",
    () =>
      withHookRun(
        withConvex(TEAM_TOKEN_DEPLOY, {
          [CANONICAL_URLS]: ok({ convexCloudUrl: "https://api.example.com", convexSiteUrl: "https://happy-otter-123.convex.site" }),
          [SET_CANONICAL_URL]: refused,
        }),
        (run) => {
          expect(run.stderr).toEndWith(`✗ Could not set the convexCloud canonical URL of happy-otter-123: ${REFUSED}\n`);
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );
});

describe("the published client", () => {
  const manifest = {
    ...DEPLOYING,
    requiredSecrets: ["CONVEX_DEPLOY_KEY"],
    fields: { ...DEPLOYING.fields, description: '"An example"', publishConfig: '{"registry":"https://npm.example.com","access":"public"}' },
  };

  test.concurrent(
    "holds the generated API, this deployment's URLs and the backend's own settings",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, files: filesOf(manifest) }, async (run) => {
        expect(run.exitCode).toBe(0);
        expect(run.calls).toContain(
          '["bunx","npm@^11.5.1","view","@example/server-client@0.1.0","version","--json","--registry","https://npm.example.com"] ' + KEY,
        );
        expect(await run.read("dist/client/package.json")).toBe(`{
  "name": "@example/server-client",
  "version": "0.1.0",
  "license": "MIT",
  "description": "An example",
  "type": "module",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/example/server.git"
  },
  "exports": {
    ".": {
      "types": "./index.d.ts",
      "default": "./index.js"
    }
  },
  "peerDependencies": {
    "convex": "^1.48.0"
  },
  "publishConfig": {
    "registry": "https://npm.example.com",
    "access": "public"
  }
}
`);
        expect(await run.read("dist/client/index.js")).toBe(`export { api } from "./_generated/api.js";
/** The URL to pass to ConvexClient or ConvexReactClient: this environment's canonical Convex API URL. */
export const convexUrl = "https://happy-otter-123.convex.cloud";
/** Where this environment's HTTP actions are served. */
export const convexSiteUrl = "https://happy-otter-123.convex.site";
/** Which deploy these functions came from. */
export const deployment = {"environment":"latest","sourceCommitSha":"${SHA}","version":"0.1.0"};
`);
        expect(await run.read("dist/client/index.d.ts")).toBe(`export { api } from "./_generated/api.js";
export type { DataModel, Doc, Id, TableNames } from "./_generated/dataModel.js";
export declare const convexUrl: string;
export declare const convexSiteUrl: string;
export declare const deployment: { readonly environment: string; readonly sourceCommitSha: string; readonly version: string };
`);
        for (const file of ["api.js", "api.d.ts", "dataModel.d.ts"]) {
          expect(await run.read(`dist/client/_generated/${file}`)).toBe(`// ${file}`);
        }
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "passes on the exports of the module the manifest names, with their types and comments",
    () => {
      const source = `/** What an account can choose. */
export const CHOICES = ["light", "dark"] as const;
export type Choice = (typeof CHOICES)[number];
export enum Plan {
  Free = "free",
}
`;
      return withHookRun({ ...DEPLOY_KEY_DEPLOY, files: exportingFrom("shared/choices.ts", source, manifest) }, async (run) => {
        expect(run.exitCode).toBe(0);
        expect(await run.read("dist/client/index.js")).toEndWith(`"version":"0.1.0"};\nexport * from "./client-exports.js";\n`);
        expect(await run.read("dist/client/index.d.ts")).toEndWith(`readonly version: string };\nexport * from "./client-exports.js";\n`);
        expect(await run.read("dist/client/client-exports.ts")).toBe(source);
        expect(await run.read("dist/client/client-exports.js")).toBe(`export const CHOICES = ["light", "dark"];
export var Plan;
(function (Plan) {
    Plan["Free"] = "free";
})(Plan || (Plan = {}));
`);
      });
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "is refused for a module that wouldn't work in it before anything reaches Convex or npm",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, files: exportingFrom("choices.ts", 'export * from "effect";\n', manifest) }, (run) => {
        expect(run.calls).toEqual([]);
        expect(run.stderr).toContain('✗ choices.ts imports "effect", but the client ships it alone: declare what it needs in it\n');
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "is published as any other when a manifest from before 0.10.0 still says provisionWithJive",
    () => {
      const backend = { ...DEPLOYING.backend, provisionWithJive: '{"serverUrl":"https://api.jive.sh"}' };
      return withHookRun({ ...DEPLOY_KEY_DEPLOY, files: filesOf({ ...DEPLOYING, requiredSecrets: ["CONVEX_DEPLOY_KEY"], backend }) }, (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS);
        expect(run.exitCode).toBe(0);
      });
    },
    TIMEOUT_MS,
  );
});

describe("deploy-plan", () => {
  const plans: ReadonlyArray<{ readonly name: string; readonly input: HookInput; readonly calls: ReadonlyArray<string>; readonly url: string }> = [
    {
      name: "the deployment's HTTP actions URL with a deploy key",
      input: DEPLOY_KEY_DEPLOY,
      calls: [...DEPLOY_KEY_CALLS.slice(1, 3), `${CANONICAL_URLS} (Convex ${DEPLOY_KEY})`],
      url: "https://happy-otter-123.convex.site",
    },
    {
      name: "the deployment's HTTP actions URL with a team access token",
      input: TEAM_TOKEN_DEPLOY,
      calls: [...TEAM_TOKEN_CALLS.slice(1, 3), `${CANONICAL_URLS} (Convex team-token)`],
      url: "https://happy-otter-123.convex.site",
    },
    {
      name: "the first HTTP actions domain the manifest declares",
      input: withEnvironment(TEAM_TOKEN_DEPLOY, {
        customDomains: [
          { domain: "api.example.com", destination: "convexCloud", canonical: true },
          { domain: "http.example.com", destination: "convexSite", canonical: false },
          { domain: "second.example.com", destination: "convexSite", canonical: true },
        ],
      }),
      calls: TEAM_TOKEN_CALLS.slice(1, 3),
      url: "https://http.example.com",
    },
  ];
  for (const { name, input, calls, url } of plans) {
    test.concurrent(
      `plans a deploy to ${name}`,
      () =>
        withHookRun({ ...input, hook: "deploy-plan" }, (run) => {
          expect(run.calls).toEqual(calls);
          expect(run.stdout).toBe(`{"deploy":true,"url":"${url}"}\n`);
          expect(run.exitCode).toBe(0);
        }),
      TIMEOUT_MS,
    );
  }

  const previewOf = (name: string, previewIdentifier: string) =>
    `{"name":"${name}","deploymentType":"preview","reference":"preview/pr-42","deploymentUrl":"https://${name}.convex.cloud","kind":"cloud"${previewIdentifier}}`;
  const previewing: HookInput = {
    ...withConvex(TEAM_TOKEN_DEPLOY, {
      [`GET https://calm-newt-1.convex.cloud/api/v1/get_canonical_urls`]: ok({
        convexCloudUrl: "https://calm-newt-1.convex.cloud",
        convexSiteUrl: "https://calm-newt-1.convex.site",
      }),
    }),
    hook: "deploy-plan",
    environment: {
      ...TEAM_TOKEN_JOB,
      JIVE_DEPLOY_ENVIRONMENT: "Preview",
      JIVE_PIPELINE_CONTEXT: contextFor({ type: "PULL_REQUEST", id: "42", destinationBranch: "main" }),
    },
    files: filesOf({
      ...DEPLOYING,
      previews: true,
      backend: { ...DEPLOYING.backend, environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }) },
    }),
  };

  test.concurrent(
    "finds a pull request's preview deployment by its identifier",
    () =>
      withHookRun(
        withConvex(previewing, {
          [LIST_DEPLOYMENTS]: {
            status: 200,
            body: `[${[previewOf("other-1", ""), previewOf("other-2", ',"previewIdentifier":null'), previewOf("calm-newt-1", ',"previewIdentifier":"pr-42"')].join(",")}]`,
          },
        }),
        (run) => {
          expect(run.stderr).toContain('Using preview deployment "pr-42": calm-newt-1\n');
          expect(run.stdout).toBe('{"deploy":true,"url":"https://calm-newt-1.convex.site"}\n');
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "creates a pull request's preview deployment when none has its identifier",
    () =>
      withHookRun(
        withConvex(previewing, {
          [LIST_DEPLOYMENTS]: { status: 200, body: `[${[previewOf("other-1", ""), previewOf("other-2", ',"previewIdentifier":null')].join(",")}]` },
          [`POST ${MANAGEMENT}/projects/7/create_deployment`]: { status: 200, body: previewOf("calm-newt-1", ',"previewIdentifier":"pr-42"') },
        }),
        (run) => {
          expect(run.calls).toContain(
            `POST ${MANAGEMENT}/projects/7/create_deployment (Bearer team-token) {"type":"preview","reference":"pr-42","region":"aws-us-east-1"}`,
          );
          expect(run.stdout).toBe('{"deploy":true,"url":"https://calm-newt-1.convex.site"}\n');
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );
});

describe("get-config", () => {
  const cicd =
    '{"cicd":{"deploy":{"verb":"Deploy to","branches":{"main":["latest"]},"previews":false,"sequentially":true},"requiredSecrets":["CONVEX_TEAM_ACCESS_TOKEN"],"runsOnPullRequests":true,"runsOn":"ubuntu-latest"},';
  const backend = '"backend-convex":{"team":551884,"project":"example","region":"aws-us-east-1",';

  test.concurrent(
    "prints a setting that is null as null",
    () =>
      withHookRun({ ...TEAM_TOKEN_DEPLOY, hook: "get-config", files: filesOf(COMPLETE_MANIFEST) }, (run) => {
        expect(run.stdout).toBe(
          `${cicd}${backend}"environments":{"latest":{"environmentVariables":{},"customDomains":[]}},"clientPackageName":"@example/server-client","clientExports":null,"afterDeploy":null}}\n`,
        );
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "prints each setting that is set",
    () =>
      withHookRun(
        {
          ...TEAM_TOKEN_DEPLOY,
          hook: "get-config",
          files: filesOf({
            ...DEPLOYING,
            backend: { ...DEPLOYING.backend, clientExports: '{"file":"choices.ts"}' },
          }),
        },
        (run) => {
          expect(run.stdout).toBe(
            `${cicd}${backend}"environments":{"latest":{"environmentVariables":{"GREETING":{"value":"hello"}},"customDomains":[]}},"clientPackageName":"@example/server-client","clientExports":{"file":"choices.ts"},"afterDeploy":{"function":"deploys:record"}}}\n`,
          );
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );
});

describe("build", () => {
  const building: HookInput = { ...TEAM_TOKEN_DEPLOY, hook: "build" };
  const TYPECHECKED = `["bunx","tsc","--noEmit","-p","convex"] ${TEAM}`;
  const ADVICE =
    'convex.json must set {"codegen": {"staticApi": true, "staticDataModel": true}} so the published client\'s types ' +
    "stand alone, without the backend's source (https://docs.convex.dev/config/convex.json).";

  test.concurrent(
    "typechecks the functions, writes package.schema.json, and reaches nothing else",
    () =>
      withHookRun(building, async (run) => {
        expect(run.calls).toEqual([TYPECHECKED]);
        expect(await run.read(PACKAGE_SCHEMA_FILE)).toBe(renderPackageSchema(PackageJsonSchema));
        expect(run.stderr).toBe(`Updated ${PACKAGE_SCHEMA_FILE}\nBuild complete\n`);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "writes package.schema.json and sets $schema in package.json when $schema is missing",
    () =>
      withHookRun(
        {
          ...building,
          files: filesOf({ ...DEPLOYING, fields: Record.remove(DEPLOYING.fields, "$schema") }),
        },
        async (run) => {
          expect(run.calls).toEqual([TYPECHECKED]);
          expect(await run.read(PACKAGE_SCHEMA_FILE)).toBe(renderPackageSchema(PackageJsonSchema));
          const SchemaLink = Schema.fromJsonString(Schema.Struct({ $schema: Schema.String }));
          const decodeSchema = Schema.decodeUnknownSync(SchemaLink, { onExcessProperty: "ignore" });
          expect(decodeSchema(await run.read("package.json")).$schema).toBe("./package.schema.json");
          expect(run.stderr).toBe(`Updated ${PACKAGE_SCHEMA_FILE}\nBuild complete\n`);
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "accepts a module the client can pass on",
    () =>
      withHookRun({ ...building, files: exportingFrom("choices.ts", 'export const CHOICES = ["light", "dark"] as const;\n', DEPLOYING) }, (run) => {
        expect(run.calls).toEqual([TYPECHECKED]);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  const withConvexJson = (text: string): HookInput => ({ ...building, files: { ...building.files, "convex.json": text } });
  const refusals: ReadonlyArray<{ readonly name: string; readonly input: HookInput; readonly calls: ReadonlyArray<string>; readonly problem: string }> = [
    {
      name: "convex.json is missing",
      input: { ...building, files: Record.remove(building.files, "convex.json") },
      calls: [],
      problem: `convex.json is missing. ${ADVICE}`,
    },
    {
      name: "convex.json cannot be read, which is not the same as missing",
      input: { ...building, files: { ...Record.remove(building.files, "convex.json"), "convex.json/file": "" } },
      calls: [],
      problem: "Cannot read convex.json: BadResource: FileSystem.readFile (convex.json)",
    },
    { name: "convex.json is not JSON", input: withConvexJson("{"), calls: [], problem: "convex.json cannot be read: Expected a valid JSON string" },
    { name: "convex.json has no codegen", input: withConvexJson("{}"), calls: [], problem: ADVICE },
    { name: "convex.json leaves out static data model types", input: withConvexJson('{"codegen":{"staticApi":true}}'), calls: [], problem: ADVICE },
    {
      name: "convex.json turns static API types off",
      input: withConvexJson('{"codegen":{"staticApi":false,"staticDataModel":true}}'),
      calls: [],
      problem: ADVICE,
    },
    {
      name: "convex is not a dependency",
      input: { ...building, files: filesOf({ ...DEPLOYING, fields: { ...DEPLOYING.fields, dependencies: "{}" } }) },
      calls: [],
      problem: '"convex" must be in dependencies: the published client declares it as a peer dependency with the same range',
    },
    {
      name: "the package has no dependencies",
      input: { ...building, files: filesOf({ ...DEPLOYING, fields: Record.remove(DEPLOYING.fields, "dependencies") }) },
      calls: [],
      problem: '"convex" must be in dependencies: the published client declares it as a peer dependency with the same range',
    },
    {
      name: "the module the client passes on is missing",
      input: { ...building, files: Record.remove(exportingFrom("choices.ts", "", DEPLOYING), "choices.ts") },
      calls: [],
      problem: "choices.ts is missing, which jive.backend-convex.clientExports says the client exports",
    },
    {
      name: "the module the client passes on cannot be read, which is not the same as missing",
      input: { ...building, files: { ...Record.remove(exportingFrom("choices.ts", "", DEPLOYING), "choices.ts"), "choices.ts/file": "" } },
      calls: [],
      problem: "Cannot read choices.ts: BadResource: FileSystem.readFile (choices.ts)",
    },
    {
      name: "the client would have no working copy of the module",
      input: { ...building, files: exportingFrom("choices.ts", 'import "effect";\nexport const api = 1;\n', DEPLOYING) },
      calls: [],
      problem:
        'choices.ts imports "effect", but the client ships it alone: declare what it needs in it\n' +
        "choices.ts exports api, which is the client's own: give it another name",
    },
    {
      name: "the functions do not typecheck",
      input: withCommand(building, "tsc", 2, "convex/deploys.ts(1,1): error TS1\n"),
      calls: [TYPECHECKED],
      problem: "Could not typecheck the Convex functions: `bunx tsc` exited with code 2",
    },
  ];
  for (const { name, input, calls, problem } of refusals) {
    test.concurrent(
      `fails when ${name}`,
      () =>
        withHookRun(input, (run) => {
          expect(run.calls).toEqual(calls);
          expect(run.stderr).toEndWith(`✗ ${problem}\n`);
          expect(run.exitCode).toBe(1);
        }),
      TIMEOUT_MS,
    );
  }
});

test.concurrent(
  "upload-artifacts reaches nothing",
  () =>
    withHookRun({ ...TEAM_TOKEN_DEPLOY, hook: "upload-artifacts" }, (run) => {
      expect(run.calls).toEqual([]);
      expect(run.stdout).toBe("");
      expect(run.stderr).toBe("Nothing to upload for example/server\n");
      expect(run.exitCode).toBe(0);
    }),
  TIMEOUT_MS,
);

const decodeBuildPlanStrict = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" });
const decodeUnifiedDeployPlanStrict = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" });

const planFilesOf = (manifest: PlanManifestText): Readonly<Record<string, string>> => ({
  "package.json": planManifestText(manifest),
  "convex.json": '{"codegen":{"staticApi":true,"staticDataModel":true}}',
  "convex/_generated/api.js": "// api.js",
  "convex/_generated/api.d.ts": "// api.d.ts",
  "convex/_generated/dataModel.d.ts": "// dataModel.d.ts",
});

const contextOn = (sourceBranch: string, event: object) =>
  JSON.stringify({ provider: "Github", repository: { owner: "example", name: "server" }, sourceBranch, sourceCommitSha: SHA, event });

describe("build-plan", () => {
  const planManifest: PlanManifestText = {
    ...COMPLETE_PLAN_MANIFEST,
    backend: { ...COMPLETE_PLAN_MANIFEST.backend, credential: '"CONVEX_DEPLOY_KEY"' },
  };

  test.concurrent(
    "emits a base build without deployment credentials",
    () =>
      withHookRun(
        {
          ...DEPLOY_KEY_DEPLOY,
          hook: "build-plan",
          environment: { JIVE_PIPELINE_CONTEXT: contextOn("main", { type: "COMMIT" }) },
          files: planFilesOf(planManifest),
        },
        (run) => {
          expect(run.calls).toEqual([]);
          expect(run.stderr).toBe("");
          expect(run.exitCode).toBe(0);
          expect(decodeBuildPlanStrict(run.stdout)).toEqual({
            tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
            ordering: "parallel",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "emits a credential-free build on a non-deploying branch or PR without Preview",
    () =>
      withHookRun(
        {
          ...DEPLOY_KEY_DEPLOY,
          hook: "build-plan",
          environment: { JIVE_PIPELINE_CONTEXT: contextOn("feature/test", { type: "PULL_REQUEST", id: "42", destinationBranch: "main" }) },
          files: planFilesOf(planManifest),
        },
        (run) => {
          expect(run.calls).toEqual([]);
          expect(run.stderr).toBe("");
          expect(run.exitCode).toBe(0);
          expect(decodeBuildPlanStrict(run.stdout)).toEqual({
            tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
            ordering: "parallel",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails loudly on an invalid manifest without polluting stdout",
    () =>
      withHookRun(
        {
          ...DEPLOY_KEY_DEPLOY,
          hook: "build-plan",
          environment: { JIVE_PIPELINE_CONTEXT: contextOn("main", { type: "COMMIT" }) },
          files: planFilesOf({ ...planManifest, backend: Record.remove(planManifest.backend, "credential") }),
        },
        (run) => {
          expect(run.stdout).toBe("");
          expect(run.stderr).toContain('jive.backend-convex.credential must be "CONVEX_TEAM_ACCESS_TOKEN" or "CONVEX_DEPLOY_KEY"');
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );
});

describe("unified deploy-plan", () => {
  const deployKeyPlanManifest: PlanManifestText = {
    ...COMPLETE_PLAN_MANIFEST,
    backend: {
      ...COMPLETE_PLAN_MANIFEST.backend,
      credential: '"CONVEX_DEPLOY_KEY"',
      environments: JSON.stringify({
        latest: {
          ...EMPTY_ENVIRONMENT,
          environmentVariables: {
            GREETING: { value: "hello" },
            WEBHOOK_SECRET: { fromSecret: "WEBHOOK_SECRET" },
          },
        },
      }),
    },
  };

  test.concurrent(
    "plans Deploy to latest on main COMMIT for a plan-mode manifest without jive.cicd",
    () =>
      withHookRun(
        {
          ...DEPLOY_KEY_DEPLOY,
          hook: "deploy-plan",
          environment: {
            JIVE_PIPELINE_CONTEXT: contextOn("main", { type: "COMMIT" }),
          },
          files: planFilesOf(deployKeyPlanManifest),
        },
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.calls).toEqual([]);
          expect(decodeUnifiedDeployPlanStrict(run.stdout)).toEqual({
            tasks: [
              {
                name: "Deploy to latest",
                environment: "latest",
                url: "https://www.npmjs.com/package/@example/server-client",
                runsOn: "ubuntu-latest",
                requiredSecrets: ["CONVEX_DEPLOY_KEY", "NPM_TOKEN", "WEBHOOK_SECRET"],
              },
            ],
            ordering: "sequential",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "emits empty tasks without calling Convex on a non-deploying branch or PR without Preview",
    () =>
      withHookRun(
        {
          ...DEPLOY_KEY_DEPLOY,
          hook: "deploy-plan",
          environment: {
            JIVE_PIPELINE_CONTEXT: contextOn("verify/build-plan-aot", { type: "COMMIT" }),
          },
          files: planFilesOf(deployKeyPlanManifest),
        },
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.calls).toEqual([]);
          expect(decodeUnifiedDeployPlanStrict(run.stdout)).toEqual({
            tasks: [],
            ordering: "sequential",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "plans Deploy to Preview on PULL_REQUEST when Preview is declared in environments",
    () =>
      withHookRun(
        {
          ...TEAM_TOKEN_DEPLOY,
          hook: "deploy-plan",
          environment: {
            JIVE_PIPELINE_CONTEXT: contextOn("feature/preview", { type: "PULL_REQUEST", id: "42", destinationBranch: "main" }),
          },
          files: planFilesOf({
            ...COMPLETE_PLAN_MANIFEST,
            backend: {
              ...COMPLETE_PLAN_MANIFEST.backend,
              environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }),
            },
          }),
        },
        (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.calls).toEqual([]);
          expect(decodeUnifiedDeployPlanStrict(run.stdout)).toEqual({
            tasks: [
              {
                name: "Deploy to Preview",
                environment: "Preview",
                url: "https://www.npmjs.com/package/@example/server-client",
                runsOn: "ubuntu-latest",
                requiredSecrets: ["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"],
              },
            ],
            ordering: "sequential",
          });
        },
      ),
    TIMEOUT_MS,
  );
});

describe("production on a deploy key and Preview on a team access token", () => {
  const GREETING_SET = { ...EMPTY_ENVIRONMENT, environmentVariables: { GREETING: { value: "hello" } } };
  const separateCredentials: PlanManifestText = {
    ...COMPLETE_PLAN_MANIFEST,
    backend: {
      ...COMPLETE_PLAN_MANIFEST.backend,
      credential: '"CONVEX_DEPLOY_KEY"',
      environments: JSON.stringify({ latest: GREETING_SET, Preview: { ...GREETING_SET, credential: "CONVEX_TEAM_ACCESS_TOKEN" } }),
      afterDeploy: '{"function":"deploys:record"}',
    },
  };
  const files = planFilesOf(separateCredentials);
  const PULL_REQUEST = { type: "PULL_REQUEST", id: "42", destinationBranch: "main" };
  const PREVIEW_JOB = { JIVE_DEPLOY_ENVIRONMENT: "Preview", JIVE_PIPELINE_CONTEXT: contextFor(PULL_REQUEST) };

  const PREVIEW = "calm-newt-1";
  const inPreview = (text: string) => text.replaceAll(LATEST.name, PREVIEW);
  /** The preview as Convex describes it when asked about it alone. */
  const PREVIEW_ALONE = {
    name: PREVIEW,
    deploymentType: "preview",
    reference: "preview/pr-42",
    deploymentUrl: `https://${PREVIEW}.convex.cloud`,
    kind: "cloud",
  };
  /** The same in the list of the project's deployments, which has its identifier too. */
  const PREVIEW_DEPLOYMENT = { ...PREVIEW_ALONE, previewIdentifier: "pr-42" };
  const LIST_LIMITS = `GET https://${PREVIEW}.convex.cloud/api/v1/list_usage_limits`;
  const CREATE_LIMIT = `POST https://${PREVIEW}.convex.cloud/api/v1/create_usage_limit`;
  const UPDATE_LIMIT = `POST https://${PREVIEW}.convex.cloud/api/v1/update_usage_limit`;
  const FIND_PREVIEW = `GET ${MANAGEMENT}/deployments/${PREVIEW}`;
  const EXPIRE_PREVIEW = `PATCH ${MANAGEMENT}/deployments/${PREVIEW}`;
  /** Convex answering for the preview deployment alone: a call to production's deployment has no answer and fails the deploy. */
  const previewConvex: HookInput["convex"] = {
    ...Object.fromEntries(Object.entries(CONVEX).map(([request, reply]) => [inPreview(request), { ...reply, body: inPreview(reply.body) }])),
    [LIST_DEPLOYMENTS]: ok([LATEST, PREVIEW_DEPLOYMENT]),
    [LIST_LIMITS]: ok({ usageLimits: [] }),
    [CREATE_LIMIT]: { status: 200, body: "" },
    [FIND_PREVIEW]: ok(PREVIEW_ALONE),
    [EXPIRE_PREVIEW]: { status: 200, body: "" },
  };

  const limitOf = (metric: string, limit: number) => ({ metric, window: "month", limitType: "disable", limit, enabled: true });
  const setting = (call: string, metric: string, limit: number) => `${call} (Convex team-token) ${JSON.stringify(limitOf(metric, limit))}`;
  /** Convex being told when to delete the preview, after it says what the deployment is. */
  const EXPIRY_CALLS = [`${FIND_PREVIEW} (Bearer team-token)`, `${EXPIRE_PREVIEW} (Bearer team-token) {"expiresAt":<time>}`];
  /** What a Preview deploy does between finding its deployment and setting its variables. */
  const LIMITING_CALLS = [
    `${LIST_LIMITS} (Convex team-token)`,
    setting(CREATE_LIMIT, "functionCalls", 50_000),
    setting(CREATE_LIMIT, "databaseIoGb", 1),
    setting(CREATE_LIMIT, "dataEgressGb", 1),
    ...EXPIRY_CALLS,
  ];
  const asPreview = (calls: ReadonlyArray<string>) =>
    calls.map((call) =>
      inPreview(call)
        .replace("server-client@0.1.0", "server-client@0.1.0-preview-a1b2c3d4")
        .replace('\\"latest\\"', '\\"Preview\\"')
        .replace('"latest"', '"preview-a1b2c3d4"'),
    );
  const BEFORE_LIMITING = asPreview(TEAM_TOKEN_CALLS.slice(0, 3));
  const previewDeploy: HookInput = {
    ...TEAM_TOKEN_DEPLOY,
    files,
    convex: previewConvex,
    environment: { ...PREVIEW_JOB, CONVEX_TEAM_ACCESS_TOKEN: "team-token" },
  };

  test.concurrent(
    "deploys production as a package with a deploy key alone does",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, files }, (run) => {
        expect(run.calls).toEqual(DEPLOY_KEY_CALLS);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "deploys a pull request to its own deployment, limited before anything else changes, never touching production's",
    () =>
      withHookRun(previewDeploy, (run) => {
        expect(run.calls).toEqual([...BEFORE_LIMITING, ...LIMITING_CALLS, ...asPreview(TEAM_TOKEN_CALLS.slice(3))]);
        expect(run.calls.join("\n")).not.toContain(LATEST.name);
        expect(run.stderr).toContain(
          [
            `Using preview deployment "pr-42": ${PREVIEW}`,
            `Usage limits on ${PREVIEW}:`,
            "  functionCalls: 50000 a month, set",
            "  databaseIoGb: 1 a month, set",
            "  dataEgressGb: 1 a month, set",
            `Convex deletes ${PREVIEW} in 3 days unless it is deployed again`,
            `Environment variables on ${PREVIEW}:`,
            "",
          ].join("\n"),
        );
        expect(run.stderr).not.toContain("team-token");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "sets no limit and no expiry on a named environment's deployment, whatever previews the project has",
    () =>
      withHookRun(withConvex(TEAM_TOKEN_DEPLOY, { [LIST_DEPLOYMENTS]: ok([PREVIEW_DEPLOYMENT, LATEST]) }), (run) => {
        expect(run.calls).toEqual(TEAM_TOKEN_CALLS);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  const holding = (usageLimits: ReadonlyArray<object>): HookInput => withConvex(previewDeploy, { [LIST_LIMITS]: ok({ usageLimits }) });
  const limitCalls = (calls: ReadonlyArray<string>) => calls.filter((call) => call.startsWith(CREATE_LIMIT) || call.startsWith(UPDATE_LIMIT));

  test.concurrent(
    "sets no limit the preview already has, and still extends its expiry",
    () =>
      withHookRun(
        holding([
          { id: "a", ...limitOf("functionCalls", 50_000) },
          { id: "b", ...limitOf("databaseIoGb", 1) },
          { id: "c", ...limitOf("dataEgressGb", 1) },
        ]),
        (run) => {
          expect(limitCalls(run.calls)).toEqual([]);
          expect(run.calls.slice(4, 6)).toEqual(EXPIRY_CALLS);
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "restores a limit that was raised or switched off, and leaves limits of another kind alone",
    () =>
      withHookRun(
        withConvex(
          holding([
            { id: "raised", ...limitOf("functionCalls", 900_000) },
            { id: "off", ...limitOf("databaseIoGb", 1), enabled: false },
            { id: "daily", ...limitOf("dataEgressGb", 1), window: "day" },
            { id: "warning", ...limitOf("dataEgressGb", 1), limitType: "warning" },
            { id: "unknown", ...limitOf("aMetricConvexAddedSince", 3) },
          ]),
          { [`${UPDATE_LIMIT}/raised`]: { status: 200, body: "" }, [`${UPDATE_LIMIT}/off`]: { status: 200, body: "" } },
        ),
        (run) => {
          expect(limitCalls(run.calls)).toEqual([
            setting(`${UPDATE_LIMIT}/raised`, "functionCalls", 50_000),
            setting(`${UPDATE_LIMIT}/off`, "databaseIoGb", 1),
            setting(CREATE_LIMIT, "dataEgressGb", 1),
          ]);
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "sets the limits the manifest gives Preview instead of the defaults",
    () => {
      const Preview = { ...GREETING_SET, credential: "CONVEX_TEAM_ACCESS_TOKEN", usageLimits: { functionCalls: 400_000, databaseIoGb: 2, dataEgressGb: 3 } };
      const backend = { ...separateCredentials.backend, environments: JSON.stringify({ latest: GREETING_SET, Preview }) };
      return withHookRun({ ...previewDeploy, files: planFilesOf({ ...separateCredentials, backend }) }, (run) => {
        expect(limitCalls(run.calls)).toEqual([
          setting(CREATE_LIMIT, "functionCalls", 400_000),
          setting(CREATE_LIMIT, "databaseIoGb", 2),
          setting(CREATE_LIMIT, "dataEgressGb", 3),
        ]);
        expect(run.exitCode).toBe(0);
      });
    },
    TIMEOUT_MS,
  );

  const STOPPING = "Stopping: a preview without its usage limits can use up what production needs.";
  const unlimited: ReadonlyArray<{
    readonly name: string;
    readonly answers: HookInput["convex"];
    readonly calls: ReadonlyArray<string>;
    readonly problem: string;
  }> = [
    {
      name: "its limits cannot be read, and has Convex delete the preview within the hour",
      answers: { [LIST_LIMITS]: refused },
      calls: [...LIMITING_CALLS.slice(0, 1), ...EXPIRY_CALLS],
      problem: `Could not list the usage limits of ${PREVIEW}: ${REFUSED}\n${STOPPING} Convex deletes ${PREVIEW} in 35 minutes unless a deploy sets them before then.`,
    },
    {
      name: "a limit cannot be set, and has Convex delete the preview within the hour",
      answers: { [CREATE_LIMIT]: refused },
      calls: [...LIMITING_CALLS.slice(0, 2), ...EXPIRY_CALLS],
      problem: `Could not limit the functionCalls of ${PREVIEW} to 50000 a month: ${REFUSED}\n${STOPPING} Convex deletes ${PREVIEW} in 35 minutes unless a deploy sets them before then.`,
    },
    {
      name: "neither its limits nor its expiry can be set, and says that it may still be running",
      answers: { [CREATE_LIMIT]: refused, [EXPIRE_PREVIEW]: refused },
      calls: [...LIMITING_CALLS.slice(0, 2), ...EXPIRY_CALLS],
      problem:
        `Could not limit the functionCalls of ${PREVIEW} to 50000 a month: ${REFUSED}\n${STOPPING} ${PREVIEW} may still be running without them, so delete it in the Convex dashboard. ` +
        `Its expiry could not be shortened: Could not set when Convex deletes preview deployment "pr-42": ${REFUSED}`,
    },
    {
      name: "its expiry cannot be set",
      answers: { [EXPIRE_PREVIEW]: refused },
      calls: LIMITING_CALLS,
      problem: `Could not set when Convex deletes preview deployment "pr-42": ${REFUSED}`,
    },
    {
      name: "Convex says its deployment is a production one, which gets no expiry",
      answers: { [FIND_PREVIEW]: ok({ ...PREVIEW_ALONE, deploymentType: "prod", reference: "latest" }) },
      calls: LIMITING_CALLS.slice(0, -1),
      problem: `Refusing to have Convex delete ${PREVIEW}: it is not preview deployment "pr-42", but ${PREVIEW}, of type "prod" with reference "latest"`,
    },
  ];
  for (const { name, answers, calls, problem } of unlimited) {
    test.concurrent(
      `stops a Preview deploy before it pushes any code when ${name}`,
      () =>
        withHookRun(withConvex(previewDeploy, answers), (run) => {
          expect(run.calls).toEqual([...BEFORE_LIMITING, ...calls]);
          expect(run.stderr).toEndWith(`✗ ${problem}\n`);
          expect(run.stderr).not.toContain("team-token");
          expect(run.exitCode).toBe(1);
        }),
      TIMEOUT_MS,
    );
  }

  const BRANCH_TAG = previewBranchTag("main");
  const TAGGED = `PUT https://registry.npmjs.org/-/package/@example%2fserver-client/dist-tags/${BRANCH_TAG}`;
  const taggingDeploy: HookInput = {
    ...TEAM_TOKEN_DEPLOY,
    files,
    convex: { ...previewConvex, [TAGGED]: ok({}) },
    environment: { ...PREVIEW_JOB, CONVEX_TEAM_ACCESS_TOKEN: "team-token", NPM_TOKEN: "npm-secret" },
  };

  test.concurrent(
    "tags the client it published with the branch, last",
    () =>
      withHookRun(taggingDeploy, (run) => {
        expect(Arr.last(run.calls)).toEqual(Option.some(`${TAGGED} (Bearer npm-secret) "0.1.0-preview-a1b2c3d4"`));
        expect(run.calls.filter((call) => call.includes('"publish"'))).toHaveLength(1);
        expect(run.stderr).toContain(`Tagged @example/server-client@0.1.0-preview-a1b2c3d4 as "${BRANCH_TAG}", the preview of branch "main"\n`);
        expect(run.stderr).not.toContain("npm-secret");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "tags a client that was already published, so running an older commit again points the branch back at it",
    () =>
      withHookRun({ ...taggingDeploy, commands: [{ matching: " view ", result: { exitCode: 0, stdout: '"0.1.0"', stderr: "" } }] }, (run) => {
        expect(run.calls.filter((call) => call.includes('"publish"'))).toEqual([]);
        expect(Arr.last(run.calls)).toEqual(Option.some(`${TAGGED} (Bearer npm-secret) "0.1.0-preview-a1b2c3d4"`));
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails when npm refuses the tag, naming it",
    () =>
      withHookRun({ ...taggingDeploy, convex: { ...previewConvex, [TAGGED]: { status: 403, body: "no" } } }, (run) => {
        expect(run.stderr).toEndWith(`✗ Could not tag @example/server-client@0.1.0-preview-a1b2c3d4 as "${BRANCH_TAG}": the registry answered 403: no\n`);
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "sets no tag without npm's token, and says so",
    () =>
      withHookRun({ ...taggingDeploy, environment: { ...PREVIEW_JOB, CONVEX_TEAM_ACCESS_TOKEN: "team-token" } }, (run) => {
        expect(run.calls.filter((call) => call.includes("dist-tags"))).toEqual([]);
        expect(run.stderr).toContain(`as "${BRANCH_TAG}": that takes NPM_TOKEN, which this job does not have\n`);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "tags no client but a preview's, and sends npm's token to no other registry",
    async () => {
      await withHookRun({ ...DEPLOY_KEY_DEPLOY, files, environment: { ...DEPLOY_KEY_DEPLOY.environment, NPM_TOKEN: "npm-secret" } }, (run) => {
        expect(run.calls.filter((call) => call.includes("dist-tags"))).toEqual([]);
        expect(run.exitCode).toBe(0);
      });
      const elsewhere = TAGGED.replace("https://registry.npmjs.org", "https://npm.example.com");
      const fields = { ...separateCredentials.fields, publishConfig: '{"registry":"https://npm.example.com/"}' };
      const published = planFilesOf({ ...separateCredentials, fields });
      await withHookRun({ ...taggingDeploy, files: published, convex: { ...previewConvex, [elsewhere]: ok({}) } }, (run) => {
        expect(Arr.last(run.calls)).toEqual(Option.some(`${elsewhere} (no authorization) "0.1.0-preview-a1b2c3d4"`));
        expect(run.exitCode).toBe(0);
      });
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops a Preview deploy that has only production's key, before it reaches Convex",
    () =>
      withHookRun({ ...DEPLOY_KEY_DEPLOY, files, environment: { ...PREVIEW_JOB, CONVEX_DEPLOY_KEY: DEPLOY_KEY } }, (run) => {
        expect(run.calls.filter((call) => call.includes("convex.dev") || call.includes("convex.cloud"))).toEqual([]);
        expect(run.stderr).toContain("✗ CONVEX_TEAM_ACCESS_TOKEN is not set.");
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  const plans = [
    { name: "a pull request", branch: "feature/preview", event: PULL_REQUEST, environment: "Preview", credential: "CONVEX_TEAM_ACCESS_TOKEN" },
    { name: "a push to main", branch: "main", event: { type: "COMMIT" }, environment: "latest", credential: "CONVEX_DEPLOY_KEY" },
  ];
  for (const { name, branch, event, environment, credential } of plans) {
    test.concurrent(
      `asks the pipeline for ${credential} alone on ${name}`,
      () =>
        withHookRun({ ...DEPLOY_KEY_DEPLOY, hook: "deploy-plan", files, environment: { JIVE_PIPELINE_CONTEXT: contextOn(branch, event) } }, (run) => {
          expect(run.calls).toEqual([]);
          const { tasks } = decodeUnifiedDeployPlanStrict(run.stdout);
          expect(tasks.map((task) => task.environment)).toEqual([environment]);
          expect(tasks.map((task) => Option.fromUndefinedOr(task.requiredSecrets))).toEqual([Option.some([credential, "NPM_TOKEN"])]);
          expect(run.exitCode).toBe(0);
        }),
      TIMEOUT_MS,
    );
  }
});

describe("get-config and JIVE_BUILD_TARGET handling", () => {
  test.concurrent(
    "get-config fails clearly when jive.cicd is omitted from a migrated manifest",
    () =>
      withHookRun(
        {
          ...TEAM_TOKEN_DEPLOY,
          hook: "get-config",
          environment: {},
          files: planFilesOf(COMPLETE_PLAN_MANIFEST),
        },
        (run) => {
          expect(run.stdout).toBe("");
          expect(run.stderr).toContain("jive.cicd is missing from package.json");
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "build handles JIVE_BUILD_TARGET=base cleanly and preserves existing dist/ artifacts",
    () =>
      withHookRun(
        {
          ...TEAM_TOKEN_DEPLOY,
          hook: "build",
          environment: { ...TEAM_TOKEN_JOB, JIVE_BUILD_TARGET: "base" },
          files: { ...planFilesOf(COMPLETE_PLAN_MANIFEST), "dist/marker.txt": "keep-me\n" },
        },
        async (run) => {
          expect(run.exitCode).toBe(0);
          expect(run.stderr).toBe(`Updated ${PACKAGE_SCHEMA_FILE}\nBuild complete\n`);
          expect(await run.read(PACKAGE_SCHEMA_FILE)).toBe(renderPackageSchema(PackageJsonSchema));
          expect(await run.read("dist/marker.txt")).toBe("keep-me\n");
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "build rejects an unknown JIVE_BUILD_TARGET",
    () =>
      withHookRun(
        {
          ...TEAM_TOKEN_DEPLOY,
          hook: "build",
          environment: { ...TEAM_TOKEN_JOB, JIVE_BUILD_TARGET: "darwin-arm64" },
          files: planFilesOf(COMPLETE_PLAN_MANIFEST),
        },
        (run) => {
          expect(run.calls).toEqual([]);
          expect(run.stderr).toEndWith('✗ Unknown JIVE_BUILD_TARGET "darwin-arm64". Expected "base".\n');
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );
});

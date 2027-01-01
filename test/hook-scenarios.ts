import { COMPLETE_MANIFEST, EMPTY_ENVIRONMENT, manifestText, type ManifestText } from "../src/internal/public/manifest-text.test";
import { EMPTY_DOMAIN_HOST } from "./fake-jive";
import type { HookInput, Reply } from "./run-hook";

/** What a hook runs against in the hook tests: a package, a run of the pipeline, and a Convex and npm that refuse nothing. */

export const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const MANAGEMENT = "https://api.convex.dev/v1";
export const DEPLOY_KEY = "prod:happy-otter-123|key-secret";
/** The deployment's own API. */
export const DEPLOYMENT = "https://happy-otter-123.convex.cloud/api/v1";

const ok = (body: object): Reply => ({ status: 200, body: JSON.stringify(body) });

/** The deployment of the environment `latest`, as the Management API lists it. */
export const LATEST = {
  name: "happy-otter-123",
  deploymentType: "prod",
  reference: "latest",
  deploymentUrl: "https://happy-otter-123.convex.cloud",
  kind: "cloud",
};

export const CONVEX: Readonly<Record<string, Reply>> = {
  [`GET ${MANAGEMENT}/teams/551884/projects/example`]: ok({ id: 7, slug: "example", teamId: 551884 }),
  [`GET ${MANAGEMENT}/projects/7/list_deployments`]: ok([LATEST]),
  [`POST ${MANAGEMENT}/deployments/happy-otter-123/create_deploy_key`]: ok({ deployKey: "minted-key" }),
  [`POST ${MANAGEMENT}/deployments/happy-otter-123/delete_deploy_key`]: { status: 200, body: "" },
  [`GET ${MANAGEMENT}/deployments/happy-otter-123/custom_domains`]: ok({ domains: [] }),
  [`GET ${DEPLOYMENT}/list_environment_variables`]: ok({ environmentVariables: {} }),
  [`POST ${DEPLOYMENT}/update_environment_variables`]: { status: 200, body: "" },
  [`GET ${DEPLOYMENT}/get_canonical_urls`]: ok({
    convexCloudUrl: "https://happy-otter-123.convex.cloud",
    convexSiteUrl: "https://happy-otter-123.convex.site",
  }),
  [`POST ${DEPLOYMENT}/update_canonical_url`]: { status: 200, body: "" },
  "POST https://api.convex.dev/api/deployment/url_for_key": { status: 200, body: '"https://happy-otter-123.convex.cloud"' },
  "POST https://api.convex.dev/api/deployment/team_and_project_for_key": ok({ teamId: 551884, project: "example", reference: "latest" }),
};

export const COMMANDS: HookInput["commands"] = [
  { matching: " view ", result: { exitCode: 1, stdout: "", stderr: "npm error code E404" } },
  { matching: " pack ", result: { exitCode: 0, stdout: '[{"filename":"client.tgz","integrity":"sha512-test"}]', stderr: "" } },
];

/** The settings of @jive-sh/server: one value written on every deploy, no domains, and a function run after the push. */
export const DEPLOYING: ManifestText = {
  ...COMPLETE_MANIFEST,
  backend: {
    ...COMPLETE_MANIFEST.backend,
    environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, environmentVariables: { GREETING: { value: "hello" } } } }),
    afterDeploy: '{"function":"deploys:record"}',
  },
};

export const contextFor = (event: object) =>
  JSON.stringify({ provider: "Github", repository: { owner: "example", name: "server" }, sourceBranch: "main", sourceCommitSha: SHA, event });

export const TEAM_TOKEN_JOB = {
  CONVEX_TEAM_ACCESS_TOKEN: "team-token",
  JIVE_DEPLOY_ENVIRONMENT: "latest",
  JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }),
};
export const DEPLOY_KEY_JOB = {
  CONVEX_DEPLOY_KEY: DEPLOY_KEY,
  JIVE_DEPLOY_ENVIRONMENT: "latest",
  JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }),
};

export const filesOf = (manifest: ManifestText): Readonly<Record<string, string>> => ({
  "package.json": manifestText(manifest),
  "convex.json": '{"codegen":{"staticApi":true,"staticDataModel":true}}',
  "convex/_generated/api.js": "// api.js",
  "convex/_generated/api.d.ts": "// api.d.ts",
  "convex/_generated/dataModel.d.ts": "// dataModel.d.ts",
});

/** The deploy hook with a team access token, which nothing refuses. */
export const TEAM_TOKEN_DEPLOY: HookInput = {
  hook: "deploy",
  environment: TEAM_TOKEN_JOB,
  files: filesOf(DEPLOYING),
  convex: CONVEX,
  commands: COMMANDS,
  domainHost: EMPTY_DOMAIN_HOST,
};

/** The deploy hook with a production deploy key, as @jive-sh/server runs it, which nothing refuses. */
export const DEPLOY_KEY_DEPLOY: HookInput = {
  ...TEAM_TOKEN_DEPLOY,
  environment: DEPLOY_KEY_JOB,
  files: filesOf({ ...DEPLOYING, requiredSecrets: ["CONVEX_DEPLOY_KEY", "NPM_TOKEN"] }),
};

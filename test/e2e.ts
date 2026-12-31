/**
 * Runs every hook but `audit` (test/audit.test.ts) of the built `jive-backend-convex` CLI against the fixture backend in `test/fixture`,
 * on a throwaway Convex project in the fixture's team, which is deleted afterwards. The fixture's client
 * is published to an npm registry this test serves itself, never to npm.
 *
 * Needs CONVEX_TEAM_ACCESS_TOKEN (a token for the fixture's team) and a prior `bun run jive:cicd:build`,
 * which installs the CLI this test runs. Its name is not a test file's, so `bun test` runs it only when named, as
 * `bun run test:e2e` does: the audit runs every test file, and the pipeline has no Convex credential.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Array as Arr, Option, Record, Schema, String as Str, pipe } from "effect";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { BuildPlan, currentEnvironment, previewBranchTag } from "jive-abstract-library";
import { PackageJsonSchema, type PackageJson } from "../src/internal/public/manifest";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI = resolve(REPO_ROOT, "node_modules/.bin/jive-backend-convex");
const MANAGEMENT_API = "https://api.convex.dev/v1";
const STALE_PROJECT_AGE_MS = 2 * 60 * 60 * 1000;
const PROJECT_PREFIX = "jive-abstract-backend-convex-e2e-";
const HOOK_TIMEOUT_MS = 10 * 60 * 1000;
/** What the fixture's `generateOnce` writes: 32 random bytes in base64, after its prefix. */
const CONNECTION_KEY = /^1:[A-Za-z0-9+/]{43}=$/;

const token = pipe(
  Option.fromUndefinedOr(process.env["CONVEX_TEAM_ACCESS_TOKEN"]),
  Option.filter(Str.isNonEmpty),
  Option.getOrElse(() => {
    throw new Error("CONVEX_TEAM_ACCESS_TOKEN is not set; the end-to-end test needs a Convex team access token for the fixture's team");
  }),
);
if (!existsSync(CLI)) throw new Error(`${CLI} does not exist; run \`bun run jive:cicd:build\` first`);

const ManifestFile = Schema.fromJsonString(PackageJsonSchema, { space: 2 });
const fixtureManifest = Schema.decodeUnknownSync(ManifestFile)(readFileSync(resolve(import.meta.dir, "fixture/package.json"), "utf-8"));
const { team, clientPackageName: fixtureClientName, region } = fixtureManifest.jive["backend-convex"];
const project = `${PROJECT_PREFIX}${randomBytes(4).toString("hex")}`;
const sha = randomBytes(20).toString("hex");
const workDir = mkdtempSync(join(tmpdir(), "jive-backend-convex-e2e-"));

/** The parts of npm's registry protocol `npm publish` and `npm view` (the deploy's version check) use. */
interface PublishedPackage {
  readonly distTags: Map<string, string>;
  readonly tarballs: Map<string, Buffer>;
}
const published = new Map<string, PublishedPackage>();
const publishedPackage = (name: string) => Option.fromUndefinedOr(published.get(name));
const PublishRequest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    "dist-tags": Schema.Record(Schema.String, Schema.String),
    /** One version, and its one tarball. */
    versions: Schema.Record(Schema.String, Schema.Unknown),
    _attachments: Schema.Record(Schema.String, Schema.Struct({ data: Schema.String })),
  }),
);
const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { origin, pathname } = new URL(request.url);
    const path = decodeURIComponent(pathname.slice(1));
    const maybeTagging = Option.fromNullOr(/^-\/package\/(.+)\/dist-tags\/([^/]+)$/.exec(path));
    if (request.method === "PUT" && Option.isSome(maybeTagging)) {
      const [name, tag] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(maybeTagging.value.slice(1));
      const version = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String))(await request.text());
      Option.getOrThrow(publishedPackage(name)).distTags.set(tag, version);
      return new Response("{}", { status: 201 });
    }
    if (request.method === "PUT") {
      const body = Schema.decodeUnknownSync(PublishRequest)(await request.text());
      const entry = Option.getOrElse(publishedPackage(body.name), (): PublishedPackage => ({ distTags: new Map(), tarballs: new Map() }));
      for (const [version, attachment] of Arr.zip(Object.keys(body.versions), Object.values(body._attachments))) {
        entry.tarballs.set(version, Buffer.from(attachment.data, "base64"));
      }
      for (const [tag, version] of Object.entries(body["dist-tags"])) entry.distTags.set(tag, version);
      published.set(body.name, entry);
      return new Response("{}", { status: 201 });
    }
    const maybeDocument = publishedPackage(path);
    if (Option.isSome(maybeDocument)) {
      const { distTags, tarballs } = maybeDocument.value;
      const versions = Object.fromEntries(
        [...tarballs.keys()].map((version) => [version, { name: path, version, dist: { tarball: `${origin}/${path}/-/${version}.tgz` } }]),
      );
      return Response.json({ name: path, "dist-tags": Object.fromEntries(distTags), versions });
    }
    const slash = path.lastIndexOf("/");
    const hasVersion = Option.exists(publishedPackage(path.slice(0, slash)), ({ tarballs }) => tarballs.has(path.slice(slash + 1)));
    return hasVersion ? new Response("{}") : new Response("{}", { status: 404 });
  },
});
const registryUrl = registry.url.origin;

/** The tarball published as `name@version`. */
const publishedTarball = (name: string, version: string) =>
  Option.getOrThrow(Option.flatMap(publishedPackage(name), ({ tarballs }) => Option.fromUndefinedOr(tarballs.get(version))));
/** The version `name`'s dist-tag points at. */
const publishedUnderTag = (name: string, tag: string) => Option.flatMap(publishedPackage(name), ({ distTags }) => Option.fromUndefinedOr(distTags.get(tag)));

/** Writes the fixture's package.json with `jive`, at `version`, publishing to the registry above. */
function writeManifestWith(version: string, jive: PackageJson["jive"]): void {
  const manifest: PackageJson = { ...fixtureManifest, version, publishConfig: Option.some({ registry: registryUrl }), jive };
  writeFileSync(join(workDir, "package.json"), `${Schema.encodeSync(ManifestFile)(manifest)}\n`);
}

function writeManifest(version: string): void {
  writeManifestWith(version, { ...fixtureManifest.jive, "backend-convex": { ...fixtureManifest.jive["backend-convex"], project } });
}

/**
 * The fixture as a package deploying with a production deploy key: one environment, `latest`, no previews or
 * custom domains (a deploy key cannot reach the Management API that makes them).
 */
function writeDeployKeyManifest(version: string): void {
  const { "backend-convex": backend } = fixtureManifest.jive;
  writeManifestWith(version, {
    cicd: Option.none(),
    "backend-convex": {
      ...backend,
      project,
      credential: Option.some("CONVEX_DEPLOY_KEY"),
      environments: {
        latest: {
          environmentVariables: {
            GREETING: { value: "hello from latest" },
            CONNECTION_KEY: { generateOnce: { type: "randomBytes", bytes: 32, prefix: "1:" } },
          },
          customDomains: [],
          credential: Option.none(),
          usageLimits: Option.none(),
        },
      },
    },
  });
}

/**
 * The actions this abstract's README says a production deploy key needs
 * (https://docs.convex.dev/team-management/role-actions#data-plane-and-runtime); the deploy-key run proves they suffice.
 */
const DEPLOY_KEY_ACTIONS = [
  "deployment:deploy",
  "deployment:env:view",
  "deployment:env:write",
  "deployment:functions:runInternalQueries",
  "deployment:functions:runInternalMutations",
  "deployment:functions:runInternalActions",
];

async function mintProductionDeployKey(deployment: Deployment, name: string): Promise<string> {
  const { deployKey } = await post(Schema.Struct({ deployKey: Schema.String }), `/deployments/${deployment.name}/create_deploy_key`, {
    name,
    expiresAt: Date.now() + 40 * 60_000,
    allowedActions: DEPLOY_KEY_ACTIONS,
  });
  return deployKey;
}

function context(event: object, sourceCommitSha = sha) {
  return JSON.stringify({
    provider: "Github",
    repository: { owner: "jive-sh", name: "jive-abstract-backend-convex" },
    sourceBranch: "main",
    sourceCommitSha,
    event,
  });
}

async function hook(name: string, env: Record<string, string> = {}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([CLI, "cicd", name], {
    cwd: workDir,
    env: { ...currentEnvironment(), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  process.stderr.write(`--- ${name} (exit ${exitCode})\n${stderr}`);
  return { exitCode, stdout, stderr };
}

/** Calls the Management API with the team's token and answers the reply's text. */
async function management(path: string, request: { readonly method: "GET" | "POST" } | { readonly method: "POST"; readonly body: string }): Promise<string> {
  const response = await fetch(`${MANAGEMENT_API}${path}`, {
    ...request,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${request.method} ${path}: ${response.status} ${text}`);
  return text;
}

type Reply<A> = Schema.Codec<A, unknown, never, never>;

async function get<A>(reply: Reply<A>, path: string): Promise<A> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(reply))(await management(path, { method: "GET" }));
}

async function post<A>(reply: Reply<A>, path: string, body: object): Promise<A> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(reply))(await management(path, { method: "POST", body: JSON.stringify(body) }));
}

async function deleteProject(id: number): Promise<void> {
  await management(`/projects/${id}/delete`, { method: "POST" });
}

const Project = Schema.Struct({ id: Schema.Number });
const findProject = () => get(Project, `/teams/${team}/projects/${project}`);

const Deployment = Schema.Struct({
  name: Schema.String,
  deploymentType: Schema.String,
  reference: Schema.String,
  previewIdentifier: Schema.OptionFromOptionalNullOr(Schema.String),
  deploymentUrl: Schema.String,
  expiresAt: Schema.OptionFromOptionalNullOr(Schema.Number),
});
type Deployment = typeof Deployment.Type;

/** The project's one deployment `matches` holds for; fails when there is none. */
async function deploymentWhere(matches: (deployment: Deployment) => boolean): Promise<Deployment> {
  const deployments = await get(Schema.Array(Deployment), `/projects/${(await findProject()).id}/list_deployments`);
  return Option.getOrThrow(Arr.findFirst(deployments, matches));
}
const stagingDeployment = () => deploymentWhere(({ reference }) => reference === "staging");

const DeployKeys = Schema.Array(Schema.Struct({ name: Schema.String }));

async function environmentVariables(deployment: Deployment): Promise<Readonly<Record<string, string>>> {
  const response = await fetch(`${deployment.deploymentUrl}/api/v1/list_environment_variables`, { headers: { Authorization: `Convex ${token}` } });
  const VariablesReply = Schema.fromJsonString(Schema.Struct({ environmentVariables: Schema.Record(Schema.String, Schema.String) }));
  return Schema.decodeUnknownSync(VariablesReply)(await response.text()).environmentVariables;
}

/** The limits at which Convex turns the deployment off for the rest of the month, by metric. */
async function monthlyLimits(deployment: Deployment): Promise<Readonly<Record<string, number>>> {
  const response = await fetch(`${deployment.deploymentUrl}/api/v1/list_usage_limits`, { headers: { Authorization: `Convex ${token}` } });
  const UsageLimit = Schema.Struct({ metric: Schema.String, window: Schema.String, limitType: Schema.String, limit: Schema.Number, enabled: Schema.Boolean });
  const { usageLimits } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ usageLimits: Schema.Array(UsageLimit) })))(await response.text());
  const enforced = usageLimits.filter(({ window, limitType, enabled }) => window === "month" && limitType === "disable" && enabled);
  return Object.fromEntries(enforced.map(({ metric, limit }) => [metric, limit]));
}

/** The value of a variable the deployment holds; fails when it holds none by that name. */
const valueOf = (variables: Readonly<Record<string, string>>, name: string) => Option.getOrThrow(Record.get(variables, name));

/** The keys a deploy generates once, as the deployment holds them. */
const generatedKeys = (variables: Readonly<Record<string, string>>) =>
  ["CONNECTION_KEY", "JWT_PRIVATE_KEY"].map((name) => ({ name, maybeValue: Record.get(variables, name) }));

const LatestDeploy = Schema.Struct({ sourceCommitSha: Schema.String, environment: Schema.String, greeting: Schema.String });

async function latestDeploy(convexUrl: string): Promise<typeof LatestDeploy.Type> {
  const response = await fetch(`${convexUrl}/api/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "deploys:latest", args: {}, format: "json" }),
  });
  const QueryReply = Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("success"), value: LatestDeploy }));
  return Schema.decodeUnknownSync(QueryReply)(await response.text()).value;
}

/** Unpacks one file from a published tarball (npm's tarballs are gzipped tar with a `package/` root). */
function fileInTarball(tarball: Buffer, path: string): string {
  const tar = gunzipSync(tarball);
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar
      .subarray(offset, offset + 100)
      .toString()
      .replace(/\0.*$/s, "");
    const size = Number.parseInt(
      tar
        .subarray(offset + 124, offset + 136)
        .toString()
        .replace(/\0.*$/s, "")
        .trim() || "0",
      8,
    );
    if (name === `package/${path}`) return tar.subarray(offset + 512, offset + 512 + size).toString();
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${path} is not in the tarball`);
}

/** Deletes projects earlier runs of this test left behind when they died before cleaning up. */
async function deleteStaleProjects(): Promise<void> {
  const Projects = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.Number, slug: Schema.String, createTime: Schema.Number })) });
  const { items } = await get(Projects, `/teams/${team}/projects`);
  for (const stale of items.filter((p) => p.slug.startsWith(PROJECT_PREFIX) && Date.now() - p.createTime > STALE_PROJECT_AGE_MS)) {
    await deleteProject(stale.id);
  }
}

beforeAll(async () => {
  await deleteStaleProjects();
  cpSync(resolve(import.meta.dir, "fixture"), workDir, { recursive: true, filter: (source) => !source.includes("node_modules") });
  writeFileSync(join(workDir, ".npmrc"), `//${registry.url.host}/:_authToken=e2e\n`);
  writeManifest("0.0.1");
  const install = Bun.spawnSync(["bun", "install"], { cwd: workDir, stdout: "inherit", stderr: "inherit" });
  if (install.exitCode !== 0) throw new Error("bun install failed in the fixture copy");
}, HOOK_TIMEOUT_MS);

afterAll(async () => {
  registry.stop(true);
  try {
    await deleteProject((await findProject()).id);
  } catch (error) {
    if (!String(error).includes("404")) throw error;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}, HOOK_TIMEOUT_MS);

test(
  "build-plan prints a valid BuildPlan and nothing else on stdout",
  async () => {
    const { exitCode, stdout } = await hook("build-plan", { JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }) });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  },
  HOOK_TIMEOUT_MS,
);

test(
  "build checks static codegen and typechecks the functions",
  async () => {
    expect((await hook("build")).exitCode).toBe(0);
  },
  HOOK_TIMEOUT_MS,
);

test(
  "deploy-plan creates the project and Staging deployment and plans a deploy to its HTTP actions URL",
  async () => {
    const { exitCode, stdout } = await hook("deploy-plan", { JIVE_DEPLOY_ENVIRONMENT: "Staging", JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }) });
    expect(exitCode).toBe(0);
    const staging = await stagingDeployment();
    expect(JSON.parse(stdout)).toEqual({ deploy: true, url: staging.deploymentUrl.replace(".convex.cloud", ".convex.site") });
  },
  HOOK_TIMEOUT_MS,
);

let firstKeys: ReturnType<typeof generatedKeys> = [];

test(
  "deploy sets variables, pushes, runs afterDeploy, adds the domain and publishes the client",
  async () => {
    const { exitCode, stderr } = await hook("deploy", { JIVE_DEPLOY_ENVIRONMENT: "Staging", JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }) });
    expect(exitCode).toBe(0);
    // The canonical domain is not verified (nobody can create example.com's records), so it must not become canonical.
    expect(stderr).toContain("is not verified yet");

    const staging = await stagingDeployment();
    const variables = await environmentVariables(staging);
    expect(valueOf(variables, "GREETING")).toBe("hello from Staging");
    expect(valueOf(variables, "CONNECTION_KEY")).toMatch(CONNECTION_KEY);
    expect(valueOf(variables, "JWT_PRIVATE_KEY")).not.toBe("");
    expect(valueOf(variables, "JWT_JWKS")).toMatch(/^data:text\/plain;charset=utf-8;base64,/);
    firstKeys = generatedKeys(variables);

    expect(await latestDeploy(staging.deploymentUrl)).toEqual({ sourceCommitSha: sha, environment: "Staging", greeting: "hello from Staging" });

    const CustomDomains = Schema.Struct({ domains: Schema.Array(Schema.Struct({ domain: Schema.String })) });
    const { domains } = await get(CustomDomains, `/deployments/${staging.name}/custom_domains`);
    expect(domains.map((d) => d.domain)).toEqual(["jive-abstract-backend-convex-e2e.example.com"]);
    const keys = await get(DeployKeys, `/deployments/${staging.name}/list_deploy_keys`);
    expect(keys.filter((key) => key.name.startsWith("jive "))).toEqual([]);

    expect(publishedUnderTag(fixtureClientName, "Staging")).toEqual(Option.some("0.0.1-Staging"));
    const tarball = publishedTarball(fixtureClientName, "0.0.1-Staging");
    const index = fileInTarball(tarball, "index.js");
    expect(index).toContain(`export const convexUrl = ${JSON.stringify(staging.deploymentUrl)};`);
    expect(fileInTarball(tarball, "_generated/api.d.ts")).toContain("latest: FunctionReference<");
    expect(fileInTarball(tarball, "client-exports.js")).toBe('export const HEALTH_PATH = "/health";\n');
  },
  HOOK_TIMEOUT_MS,
);

test(
  "a later commit with no version bump deploys its functions and leaves the published client alone",
  async () => {
    const laterSha = randomBytes(20).toString("hex");
    const clientBefore = publishedTarball(fixtureClientName, "0.0.1-Staging");
    const { exitCode, stderr } = await hook("deploy", { JIVE_DEPLOY_ENVIRONMENT: "Staging", JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }, laterSha) });
    expect(exitCode).toBe(0);
    expect(stderr).toContain(`${fixtureClientName}@0.0.1-Staging is already on ${registryUrl}`);
    expect(stderr).toContain("Not publishing the client");

    const staging = await stagingDeployment();
    expect((await latestDeploy(staging.deploymentUrl)).sourceCommitSha).toBe(laterSha);
    expect(Option.map(publishedPackage(fixtureClientName), ({ tarballs }) => [...tarballs.keys()])).toEqual(Option.some(["0.0.1-Staging"]));
    expect(publishedTarball(fixtureClientName, "0.0.1-Staging")).toBe(clientBefore);
  },
  HOOK_TIMEOUT_MS,
);

test(
  "a later deploy keeps generate-once keys and updates the rest",
  async () => {
    writeManifest("0.0.2");
    expect((await hook("deploy", { JIVE_DEPLOY_ENVIRONMENT: "Staging", JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }) })).exitCode).toBe(0);
    expect(generatedKeys(await environmentVariables(await stagingDeployment()))).toEqual(firstKeys);
  },
  HOOK_TIMEOUT_MS,
);

test(
  "Preview deploys a pull request to its own preview deployment and client tag",
  async () => {
    const event = { type: "PULL_REQUEST", id: "7", destinationBranch: "main" };
    expect((await hook("deploy-plan", { JIVE_DEPLOY_ENVIRONMENT: "Preview", JIVE_PIPELINE_CONTEXT: context(event) })).exitCode).toBe(0);
    expect((await hook("deploy", { JIVE_DEPLOY_ENVIRONMENT: "Preview", JIVE_PIPELINE_CONTEXT: context(event) })).exitCode).toBe(0);

    const preview = await deploymentWhere(({ previewIdentifier }) => Option.contains(previewIdentifier, "pr-7"));
    expect(preview.deploymentType).toBe("preview");
    expect(await monthlyLimits(preview)).toEqual({ functionCalls: 50_000, databaseIoGb: 1, dataEgressGb: 1 });
    const daysLeft = (Option.getOrThrow(preview.expiresAt) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(daysLeft).toBeGreaterThan(2.9);
    expect(daysLeft).toBeLessThanOrEqual(3);
    expect((await latestDeploy(preview.deploymentUrl)).greeting).toBe("hello from Preview");
    const tag = `preview-${sha.slice(0, 8)}`;
    expect(publishedUnderTag(fixtureClientName, tag)).toEqual(Option.some(`0.0.2-${tag}`));
    expect(publishedUnderTag(fixtureClientName, previewBranchTag("main"))).toEqual(Option.some(`0.0.2-${tag}`));
  },
  HOOK_TIMEOUT_MS,
);

test(
  "upload-artifacts succeeds without doing anything",
  async () => {
    expect((await hook("upload-artifacts", { JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }) })).exitCode).toBe(0);
  },
  HOOK_TIMEOUT_MS,
);

test(
  "with only a production deploy key, the hooks deploy to the key's deployment and publish the client",
  async () => {
    const latest = await post(Deployment, `/projects/${(await findProject()).id}/create_deployment`, { type: "prod", reference: "latest", region });
    const deployKey = await mintProductionDeployKey(latest, "e2e production deploy key");
    expect(deployKey.startsWith(`prod:${latest.name}|`)).toBe(true);

    writeDeployKeyManifest("0.0.3");
    const env = {
      CONVEX_TEAM_ACCESS_TOKEN: "",
      CONVEX_DEPLOY_KEY: deployKey,
      JIVE_DEPLOY_ENVIRONMENT: "latest",
      JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }),
    };
    const plan = await hook("deploy-plan", env);
    expect(plan.exitCode).toBe(0);
    expect(JSON.parse(plan.stdout)).toEqual({ deploy: true, url: latest.deploymentUrl.replace(".convex.cloud", ".convex.site") });

    const { exitCode, stderr } = await hook("deploy", env);
    expect(exitCode).toBe(0);
    expect(stderr).toContain(`the deployment CONVEX_DEPLOY_KEY names`);
    expect(await latestDeploy(latest.deploymentUrl)).toEqual({ sourceCommitSha: sha, environment: "latest", greeting: "hello from latest" });
    expect(valueOf(await environmentVariables(latest), "CONNECTION_KEY")).toMatch(CONNECTION_KEY);
    const keys = await get(DeployKeys, `/deployments/${latest.name}/list_deploy_keys`);
    expect(keys.map((key) => key.name).filter((name) => name.startsWith("jive "))).toEqual([]);
    expect(publishedUnderTag(fixtureClientName, "latest")).toEqual(Option.some("0.0.3"));
  },
  HOOK_TIMEOUT_MS,
);

test(
  "a production deploy key for another environment's deployment is refused before anything changes",
  async () => {
    const staging = await stagingDeployment();
    const stagingKey = await mintProductionDeployKey(staging, "e2e staging deploy key");
    const before = await latestDeploy(staging.deploymentUrl);
    const { exitCode, stderr } = await hook("deploy", {
      CONVEX_TEAM_ACCESS_TOKEN: "",
      CONVEX_DEPLOY_KEY: stagingKey,
      JIVE_DEPLOY_ENVIRONMENT: "latest",
      JIVE_PIPELINE_CONTEXT: context({ type: "COMMIT" }, randomBytes(20).toString("hex")),
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(`reference "staging", not "latest"`);
    expect(await latestDeploy(staging.deploymentUrl)).toEqual(before);
  },
  HOOK_TIMEOUT_MS,
);

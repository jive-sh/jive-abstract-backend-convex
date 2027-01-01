import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Option, Redacted, Result, Schema, pipe } from "effect";
import { Headers, HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { COMPLETE_MANIFEST, EMPTY_ENVIRONMENT, manifestText, type ManifestText } from "../../public/manifest-text.test";
import { PackageJsonSchema } from "../../public/manifest";
import { ClientPackageImpl } from "../client-package/impl";
import { ConvexCliImpl } from "../convex-cli/impl";
import { ConvexCredential, type DeployKeyDeployment } from "../convex-credential/interface";
import { ConvexCredentialImpl } from "../convex-credential/impl";
import { ConvexDeploymentApiImpl } from "../convex-deployment-api/impl";
import { ConvexHttpImpl } from "../convex-http/impl";
import { ConvexManagementApiImpl } from "../convex-management-api/impl";
import type { ConvexDeployment, CustomDomainStatus } from "../convex-management-api/interface";
import { DomainHostImpl } from "../domain-host/impl";
import type { DnsRecordSet, DnsZone } from "../domain-host/interface";
import { EnvironmentVariablesImpl } from "../environment-variables/impl";
import { backendModules } from "../index";
import { PackageImpl } from "../package/impl";
import { BackendImpl, candidateZonesFor, normalizeDnsName, normalizeTxtValue, relativeDnsNameInZone } from "./impl";

/**
 * The deploy hook's flow under each credential, every module but Backend replaced by a fake that logs its call.
 * Nothing here reaches Convex or npm.
 */

const context: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "server" },
  sourceBranch: "main",
  sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  event: { type: "COMMIT" },
};

const MANIFEST: ManifestText = {
  ...COMPLETE_MANIFEST,
  backend: { ...COMPLETE_MANIFEST.backend, afterDeploy: '{"function":"deploys:record"}' },
};
const decode = (manifest: ManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(manifestText(manifest));

const KEY_DEPLOYMENT: ConvexDeployment = { name: "happy-otter-123", cloudUrl: "https://happy-otter-123.convex.cloud" };
const MINTED_DEPLOYMENT: ConvexDeployment = { name: "minted-deployment-1", cloudUrl: "https://minted-deployment-1.convex.cloud" };

let calls: Array<string> = [];
beforeEach(() => {
  calls = [];
});

type RecordSetSpec = { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> };

interface Scenario {
  readonly environment: string;
  readonly manifest: ManifestText;
  readonly credential: ConvexCredential;
  /** The deployment Convex says the deploy key names. */
  readonly named: DeployKeyDeployment;
  readonly customDomains: ReadonlyArray<CustomDomainStatus>;
  readonly getZone: (zone: string) => Result.Result<Option.Option<DnsZone>, string>;
  readonly getRecordSet: (id: string) => Result.Result<Option.Option<DnsRecordSet>, string>;
  readonly createRecordSet: (spec: RecordSetSpec) => Result.Result<DnsRecordSet, string>;
  readonly updateRecordSet: (input: { readonly id: string; readonly values: ReadonlyArray<string> }) => Result.Result<DnsRecordSet, string>;
}

const EXAMPLE_ZONE: DnsZone = { id: "example.com", name: "example.com", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };

const dnsRecordSet = (input: {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly values: ReadonlyArray<string>;
}): DnsRecordSet => ({
  ...input,
  maybeTtlSeconds: Option.none(),
});

function layerFor(input: Scenario) {
  return pipe(
    BackendImpl.Layer,
    Layer.provideMerge(
      Layer.mergeAll(
        PackageImpl.mockLayer({
          *load() {
            return decode(input.manifest);
          },
        }),
        ConvexCredentialImpl.mockLayer({
          *current() {
            return input.credential;
          },
          *deployKeyDeployment() {
            calls.push("ask which deployment the key names");
            return input.named;
          },
        }),
        ConvexManagementApiImpl.mockLayer({
          *ensureProject() {
            calls.push("ensure project");
            return { id: 1, slug: "example", teamId: 551884 };
          },
          *ensureDeployment() {
            calls.push("ensure deployment");
            return MINTED_DEPLOYMENT;
          },
          *createDeployKey() {
            calls.push("mint deploy key");
            return Redacted.make("minted-key");
          },
          *deleteDeployKey() {
            calls.push("delete deploy key");
          },
          *listCustomDomains() {
            calls.push("list custom domains");
            return input.customDomains;
          },
          *createCustomDomain({ domain, destination }) {
            calls.push(`create custom domain ${domain} (${destination})`);
          },
        }),
        DomainHostImpl.mockLayer({
          *getZone(organization, zone) {
            calls.push(`get zone ${organization}:${zone}`);
            return yield* Effect.fromResult(input.getZone(zone));
          },
          *getRecordSet(organization, id) {
            calls.push(`get record set ${organization}:${id}`);
            return yield* Effect.fromResult(input.getRecordSet(id));
          },
          *createRecordSet(organization, spec) {
            calls.push(`create record set ${organization}:${spec.zone}/${spec.name}/${spec.type}=[${spec.values.join(",")}]`);
            return yield* Effect.fromResult(input.createRecordSet(spec));
          },
          *updateRecordSet(organization, update) {
            calls.push(`update record set ${organization}:${update.id}=[${update.values.join(",")}]`);
            return yield* Effect.fromResult(input.updateRecordSet(update));
          },
        }),
        ConvexDeploymentApiImpl.mockLayer({
          *getCanonicalUrls(deployment) {
            return { convexCloud: deployment.cloudUrl, convexSite: deployment.cloudUrl.replace(".cloud", ".site") };
          },
          *setCanonicalUrl({ destination, maybeUrl }) {
            calls.push(`set canonical url ${destination}=${Option.getOrElse(maybeUrl, () => "default")}`);
          },
        }),
        EnvironmentVariablesImpl.mockLayer({
          *apply({ deployment }) {
            calls.push(`apply variables on ${deployment.name}`);
          },
        }),
        ConvexCliImpl.mockLayer({
          *deploy({ deployKey }) {
            calls.push(`push with ${Redacted.value(deployKey)}`);
          },
          *run({ deployKey, functionName }) {
            calls.push(`run ${functionName} with ${Redacted.value(deployKey)}`);
          },
        }),
        ClientPackageImpl.mockLayer({
          *checkPublishable() {},
          *plan() {
            return { deploy: false } as const;
          },
          *publish() {
            calls.push("publish client");
          },
        }),
      ),
    ),
  );
}

function deploy(scenario: Scenario): Promise<Exit.Exit<void, string>> {
  return Effect.runPromiseExit(
    pipe(
      effunct(function* () {
        yield* (yield* backendModules.Backend).deploy({ environment: scenario.environment, context });
      })(),
      Effect.provide(layerFor(scenario)),
    ),
  );
}

const teamToken = ConvexCredential.TeamAccessToken({ token: Redacted.make("team-token") });
const deployKey = ConvexCredential.DeployKey({ key: Redacted.make("prod:happy-otter-123|secret"), deploymentName: "happy-otter-123" });

/** The manifest's own deployment, as the key names it. */
const OWN_DEPLOYMENT: DeployKeyDeployment = { deployment: KEY_DEPLOYMENT, teamId: 551884, projectSlug: "example", maybeReference: Option.some("latest") };
const WITH_TEAM_TOKEN: Scenario = {
  environment: "latest",
  manifest: MANIFEST,
  credential: teamToken,
  named: OWN_DEPLOYMENT,
  customDomains: [],
  getZone: (zone) => (zone === "example.com" ? Result.succeed(Option.some(EXAMPLE_ZONE)) : Result.succeed(Option.none())),
  getRecordSet: () => Result.succeed(Option.none()),
  createRecordSet: (spec) => Result.succeed(dnsRecordSet({ id: `${spec.zone.toLowerCase()}/${spec.name.toLowerCase()}/${spec.type.toLowerCase()}`, ...spec })),
  updateRecordSet: ({ id, values }) => Result.succeed(dnsRecordSet({ id, zone: "example.com", name: "api", type: "CNAME", values })),
};
const WITH_DEPLOY_KEY: Scenario = { ...WITH_TEAM_TOKEN, credential: deployKey };

describe("with a team access token", () => {
  test("ensures the project and deployment, pushes with a key minted for the run, deletes it, and manages custom domains", async () => {
    expect(Exit.isSuccess(await deploy(WITH_TEAM_TOKEN))).toBe(true);
    expect(calls).toEqual([
      "ensure project",
      "ensure deployment",
      "apply variables on minted-deployment-1",
      "mint deploy key",
      "push with minted-key",
      "run deploys:record with minted-key",
      "delete deploy key",
      "list custom domains",
      "list custom domains",
    ]);
  });
});

describe("with a production deploy key", () => {
  test("deploys to the key's deployment with the key itself, touching no Management API", async () => {
    expect(Exit.isSuccess(await deploy(WITH_DEPLOY_KEY))).toBe(true);
    expect(calls).toEqual([
      "ask which deployment the key names",
      "apply variables on happy-otter-123",
      "push with prod:happy-otter-123|secret",
      "run deploys:record with prod:happy-otter-123|secret",
    ]);
  });

  async function refusal(scenario: Scenario): Promise<string> {
    const exit = await deploy(scenario);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.filter((call) => call !== "ask which deployment the key names")).toEqual([]);
    return JSON.stringify(exit);
  }

  test("refuses a key whose deployment is another team's, project's or environment's, before changing anything", async () => {
    expect(await refusal({ ...WITH_DEPLOY_KEY, named: { ...OWN_DEPLOYMENT, teamId: 1 } })).toContain("team 1, not 551884");
    expect(await refusal({ ...WITH_DEPLOY_KEY, named: { ...OWN_DEPLOYMENT, projectSlug: "other" } })).toContain('project \\"other\\", not \\"example\\"');
    expect(await refusal({ ...WITH_DEPLOY_KEY, named: { ...OWN_DEPLOYMENT, maybeReference: Option.some("production") } })).toContain(
      'reference \\"production\\", not \\"latest\\"',
    );
    expect(await refusal({ ...WITH_DEPLOY_KEY, named: { ...OWN_DEPLOYMENT, maybeReference: Option.none() } })).toContain(
      'reference \\"(none)\\", not \\"latest\\"',
    );
  });

  test("refuses a Preview environment, which only a team access token can create", async () => {
    const manifest = {
      ...MANIFEST,
      previews: true,
      backend: { ...MANIFEST.backend, environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }) },
    };
    expect(await refusal({ ...WITH_DEPLOY_KEY, environment: "Preview", manifest })).toContain("only CONVEX_TEAM_ACCESS_TOKEN can create");
  });
});

describe("Convex HTTP under a deploy key", () => {
  test("a Management API call fails naming its step, before anything is sent; a deployment API call carries the key", async () => {
    const sent: Array<{ readonly url: string; readonly maybeAuthorization: Option.Option<string> }> = [];
    const fakeConvex = HttpClient.make((request) =>
      Effect.sync(() => {
        sent.push({ url: request.url, maybeAuthorization: Headers.get(request.headers, "authorization") });
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ convexCloudUrl: "c", convexSiteUrl: "s" }), { status: 200 }));
      }),
    );
    const layer = pipe(
      ConvexHttpImpl.Layer,
      Layer.provideMerge(
        ConvexCredentialImpl.mockLayer({
          *current() {
            return deployKey;
          },
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, fakeConvex)),
    );
    const management = await Effect.runPromiseExit(
      pipe(
        effunct(function* () {
          yield* (yield* backendModules.ConvexHttp).sendWithoutReply({
            method: "POST",
            url: "https://api.convex.dev/v1/projects/1/create_deployment",
            auth: "Bearer",
            purpose: 'create deployment "latest"',
            maybeBody: Option.none(),
          });
        })(),
        Effect.provide(layer),
      ),
    );
    expect(JSON.stringify(management)).toContain('Could not create deployment \\"latest\\": that is a Management API call');
    expect(sent).toEqual([]);

    const deploymentApi = await Effect.runPromiseExit(
      pipe(
        effunct(function* () {
          yield* (yield* backendModules.ConvexHttp).sendWithoutReply({
            method: "GET",
            url: "https://happy-otter-123.convex.cloud/api/v1/get_canonical_urls",
            auth: "Convex",
            purpose: "read",
          });
        })(),
        Effect.provide(layer),
      ),
    );
    expect(Exit.isSuccess(deploymentApi)).toBe(true);
    expect(sent).toEqual([
      {
        url: "https://happy-otter-123.convex.cloud/api/v1/get_canonical_urls",
        maybeAuthorization: Option.some("Convex prod:happy-otter-123|secret"),
      },
    ]);
  });
});

describe("DNS helpers", () => {
  test("normalizes DNS names, TXT values, relative names, and zone suffix candidates", () => {
    expect(normalizeDnsName("  API.Example.COM.  ")).toBe("api.example.com");
    expect(normalizeTxtValue('  "happy-otter-123"  ')).toBe("happy-otter-123");
    expect(normalizeTxtValue("happy-otter-123")).toBe("happy-otter-123");
    expect(relativeDnsNameInZone("api.example.com", "example.com")).toBe("api");
    expect(relativeDnsNameInZone("_convex_domains.api.example.com", "example.com")).toBe("_convex_domains.api");
    expect(relativeDnsNameInZone("example.com", "example.com")).toBe("@");
    expect(relativeDnsNameInZone("_convex_domains.example.com", "example.com")).toBe("_convex_domains");
    expect(candidateZonesFor("v1.api.example.com")).toEqual(["v1.api.example.com", "api.example.com", "example.com"]);
    expect(candidateZonesFor("example.com")).toEqual(["example.com"]);
  });
});

describe("custom-domain DNS reconciliation", () => {
  const manifestWithDomains = (customDomains: ReadonlyArray<object>): ManifestText => ({
    ...MANIFEST,
    backend: {
      ...MANIFEST.backend,
      environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, customDomains } }),
    },
  });

  const apiDomain = { domain: "api.example.com", destination: "convexCloud", canonical: true };
  const apexDomain = { domain: "example.com", destination: "convexSite", canonical: true };

  test("suffix-walks past refused narrower zone and creates missing CNAME and TXT record sets, waiting for verification before canonical promotion", async () => {
    const exit = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apiDomain]),
      customDomains: [{ domain: "api.example.com", destination: "convexCloud", verified: false }],
      getZone: (zone) =>
        zone === "api.example.com"
          ? Result.fail('Cannot read DNS zone "api.example.com": no grant of "read"')
          : zone === "example.com"
            ? Result.succeed(Option.some(EXAMPLE_ZONE))
            : Result.succeed(Option.none()),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.slice(calls.indexOf("list custom domains"))).toEqual([
      "list custom domains",
      "get zone jive-sh:api.example.com",
      "get zone jive-sh:example.com",
      "get record set jive-sh:example.com/api/cname",
      "create record set jive-sh:example.com/api/CNAME=[convex.domains]",
      "get record set jive-sh:example.com/_convex_domains.api/txt",
      "create record set jive-sh:example.com/_convex_domains.api/TXT=[minted-deployment-1]",
      "list custom domains",
    ]);
  });

  test("creates apex CNAME (@) and _convex_domains TXT record sets and promotes canonical URL once verified", async () => {
    const exit = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apexDomain]),
      customDomains: [{ domain: "example.com", destination: "convexSite", verified: true }],
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.slice(calls.indexOf("list custom domains"))).toEqual([
      "list custom domains",
      "get zone jive-sh:example.com",
      "get record set jive-sh:example.com/@/cname",
      "create record set jive-sh:example.com/@/CNAME=[convex.domains]",
      "get record set jive-sh:example.com/_convex_domains/txt",
      "create record set jive-sh:example.com/_convex_domains/TXT=[minted-deployment-1]",
      "list custom domains",
      "set canonical url convexSite=https://example.com",
    ]);
  });

  test("updates drifted CNAME and TXT record sets in place", async () => {
    const exit = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apiDomain]),
      customDomains: [{ domain: "api.example.com", destination: "convexCloud", verified: true }],
      getRecordSet: (id) =>
        id === "example.com/api/cname"
          ? Result.succeed(Option.some(dnsRecordSet({ id, zone: "example.com", name: "api", type: "CNAME", values: ["stale.example.net"] })))
          : Result.succeed(Option.some(dnsRecordSet({ id, zone: "example.com", name: "_convex_domains.api", type: "TXT", values: ["old-otter-999"] }))),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.slice(calls.indexOf("list custom domains"))).toEqual([
      "list custom domains",
      "get zone jive-sh:api.example.com",
      "get zone jive-sh:example.com",
      "get record set jive-sh:example.com/api/cname",
      "update record set jive-sh:example.com/api/cname=[convex.domains]",
      "get record set jive-sh:example.com/_convex_domains.api/txt",
      "update record set jive-sh:example.com/_convex_domains.api/txt=[minted-deployment-1]",
      "list custom domains",
      "set canonical url convexCloud=https://api.example.com",
    ]);
  });

  test("is an idempotent no-op when CNAME (ignoring case/trailing dot) and TXT (ignoring surrounding quotes) already match", async () => {
    const exit = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apiDomain]),
      customDomains: [{ domain: "api.example.com", destination: "convexCloud", verified: true }],
      getRecordSet: (id) =>
        id === "example.com/api/cname"
          ? Result.succeed(Option.some(dnsRecordSet({ id, zone: "example.com", name: "api", type: "CNAME", values: ["CONVEX.DOMAINS."] })))
          : Result.succeed(
              Option.some(dnsRecordSet({ id, zone: "example.com", name: "_convex_domains.api", type: "TXT", values: ['"minted-deployment-1"'] })),
            ),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.slice(calls.indexOf("list custom domains"))).toEqual([
      "list custom domains",
      "get zone jive-sh:api.example.com",
      "get zone jive-sh:example.com",
      "get record set jive-sh:example.com/api/cname",
      "get record set jive-sh:example.com/_convex_domains.api/txt",
      "list custom domains",
      "set canonical url convexCloud=https://api.example.com",
    ]);
  });

  test("fails deploy and stops before canonical promotion on missing zone, permission refusal, or CNAME/TXT conflict", async () => {
    const missingZone = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apiDomain]),
      getZone: () => Result.succeed(Option.none()),
    });
    expect(Exit.isFailure(missingZone)).toBe(true);
    expect(JSON.stringify(missingZone)).toContain('No DNS zone matching \\"api.example.com\\"');

    calls = [];
    const txtRefusal = await deploy({
      ...WITH_TEAM_TOKEN,
      manifest: manifestWithDomains([apiDomain]),
      customDomains: [{ domain: "api.example.com", destination: "convexCloud", verified: true }],
      createRecordSet: (spec) =>
        spec.type === "TXT"
          ? Result.fail('Cannot create DNS TXT record set "example.com/_convex_domains.api/txt": write permission required')
          : Result.succeed(dnsRecordSet({ id: "example.com/api/cname", ...spec })),
    });
    expect(Exit.isFailure(txtRefusal)).toBe(true);
    expect(JSON.stringify(txtRefusal)).toContain("example.com/_convex_domains.api/txt");
    expect(calls.some((call) => call.startsWith("set canonical url"))).toBe(false);
  });
});

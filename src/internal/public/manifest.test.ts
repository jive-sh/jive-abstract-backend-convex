import { expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import {
  COMPLETE_MANIFEST,
  COMPLETE_PLAN_MANIFEST,
  EMPTY_ENVIRONMENT,
  manifestText,
  planManifestText,
  type ManifestText,
  type PlanManifestText,
} from "./manifest-text.test";
import { PackageJsonSchema, credentialSecretOf, type PackageJson } from "./manifest";

const decode = (manifest: ManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(manifestText(manifest));
const decodePlan = (manifest: PlanManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(planManifestText(manifest));
const withBackend = (fields: Readonly<Record<string, string>>): ManifestText => ({
  ...COMPLETE_MANIFEST,
  backend: { ...COMPLETE_MANIFEST.backend, ...fields },
});
const withEnvironments = (environments: object): ManifestText => withBackend({ environments: JSON.stringify(environments) });
const withoutBackendField = (name: string): ManifestText => ({ ...COMPLETE_MANIFEST, backend: Record.remove(COMPLETE_MANIFEST.backend, name) });

test("a package whose environments match its deploy targets decodes", () => {
  expect(decode(COMPLETE_MANIFEST).jive["backend-convex"].project).toBe("example");
});

test("every deploy target needs an environment entry, and Preview does when previews are on", () => {
  expect(() => decode({ ...COMPLETE_MANIFEST, branches: { main: ["latest", "Staging"] } })).toThrow(/no entry for "Staging"/);
  expect(() => decode({ ...COMPLETE_MANIFEST, previews: true })).toThrow(/no entry for "Preview"/);
});

test("an environment nothing deploys to is rejected rather than ignored", () => {
  expect(() => decode(withEnvironments({ latest: EMPTY_ENVIRONMENT, Staging: EMPTY_ENVIRONMENT }))).toThrow(/"Staging" is not a deploy target/);
});

test("environment names must be usable as Convex deployment references", () => {
  const named = (name: string) => () => decode({ ...withEnvironments({ [name]: EMPTY_ENVIRONMENT }), branches: { main: [name] } });
  expect(named("dev")).toThrow(/reserves/);
  expect(named("QA")).toThrow(/3 to 100/);
  expect(named("happy-otter-123")).toThrow(/deployment name/);
  expect(named("local-one")).toThrow(/starts with "local-"/);
});

test("no environment is named like a branch's tag, since its name is its client's tag", () => {
  const named = (name: string) => () => decode({ ...withEnvironments({ [name]: EMPTY_ENVIRONMENT }), branches: { main: [name] } });
  expect(named("Preview-Branch-one")).toThrow(/starts with "preview-branch-", which tags the preview clients of a branch/);
  expect(named("preview-of-branches")).not.toThrow();
});

test("two environments whose names differ only in case would share a deployment", () => {
  expect(() => decode({ ...withEnvironments({ latest: EMPTY_ENVIRONMENT, Latest: EMPTY_ENVIRONMENT }), branches: { main: ["latest", "Latest"] } })).toThrow(
    'environments "latest" and "Latest" would share one Convex deployment',
  );
});

test("Preview cannot have custom domains", () => {
  const domain = { domain: "api.example.com", destination: "convexSite", canonical: false };
  expect(() =>
    decode({ ...withEnvironments({ latest: EMPTY_ENVIRONMENT, Preview: { ...EMPTY_ENVIRONMENT, customDomains: [domain] } }), previews: true }),
  ).toThrow(/cannot have custom domains/);
});

test("at most one canonical domain per destination", () => {
  const domains = ["a.example.com", "b.example.com"].map((domain) => ({ domain, destination: "convexCloud", canonical: true }));
  expect(() => decode(withEnvironments({ latest: { ...EMPTY_ENVIRONMENT, customDomains: domains } }))).toThrow(/at most one/);
});

test("a key pair's public variable cannot also be declared", () => {
  const environmentVariables = {
    JWT_PRIVATE_KEY: { generateOnce: { type: "es256KeyPair", publicJwksVariable: "JWT_JWKS" } },
    JWT_JWKS: { value: "x" },
  };
  expect(() => decode(withEnvironments({ latest: { ...EMPTY_ENVIRONMENT, environmentVariables } }))).toThrow(/written by JWT_PRIVATE_KEY/);
});

test("exactly one Convex credential must be a required secret, since every deploy hook authenticates with it", () => {
  const listing = (requiredSecrets: ReadonlyArray<string>) => decode({ ...COMPLETE_MANIFEST, requiredSecrets });
  expect(() => listing([])).toThrow(/exactly one of CONVEX_TEAM_ACCESS_TOKEN and CONVEX_DEPLOY_KEY.*neither/);
  expect(() => listing(["CONVEX_TEAM_ACCESS_TOKEN", "CONVEX_DEPLOY_KEY"])).toThrow(/lists both/);
  expect(listing(["CONVEX_DEPLOY_KEY", "NPM_TOKEN"]).jive["backend-convex"].project).toBe("example");
});

test("a manifest that leaves requiredSecrets out names no credential", () => {
  const text = manifestText(COMPLETE_MANIFEST);
  const without = text.replace(',"requiredSecrets":["CONVEX_TEAM_ACCESS_TOKEN"]', "");
  expect(without).not.toBe(text);
  expect(() => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(without)).toThrow(/neither/);
});

test("a deploy key cannot create preview deployments or add custom domains", () => {
  const previewing = { ...withEnvironments({ latest: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }), previews: true };
  const requiredSecrets = ["CONVEX_DEPLOY_KEY"];
  expect(() => decode({ ...previewing, requiredSecrets })).toThrow(/previews needs CONVEX_TEAM_ACCESS_TOKEN/);
  const domain = { domain: "api.example.com", destination: "convexCloud", canonical: true };
  expect(() => decode({ ...withEnvironments({ latest: { ...EMPTY_ENVIRONMENT, customDomains: [domain] } }), requiredSecrets })).toThrow(
    /"latest" declares custom domains, which need CONVEX_TEAM_ACCESS_TOKEN/,
  );
  expect(Option.map(decode(previewing).jive.cicd, (cicd) => cicd.deploy.previews)).toEqual(Option.some(true));
});

test.each(["null", '{"serverUrl":"https://api.jive.sh"}'])(
  "a manifest from before 0.10.0 that still says provisionWithJive is %s decodes, without it",
  (provisionWithJive) => {
    expect(decode(withBackend({ provisionWithJive }))).toEqual(decode(COMPLETE_MANIFEST));
  },
);

test("afterDeploy is required: null runs nothing, { function } runs that function after the push", () => {
  expect(decode(withBackend({ afterDeploy: '{"function":"deploys:record"}' })).jive["backend-convex"].afterDeploy).toEqual(
    Option.some({ function: "deploys:record" }),
  );
  expect(decode(withBackend({ afterDeploy: "null" })).jive["backend-convex"].afterDeploy).toEqual(Option.none());
  expect(() => decode(withoutBackendField("afterDeploy"))).toThrow(/afterDeploy/);
});

test("clientExports is required: null publishes the generated API alone, { file } adds that module's exports", () => {
  const clientExports = (text: string) => decode(withBackend({ clientExports: text })).jive["backend-convex"].clientExports;
  expect(clientExports('{"file":"client-exports.ts"}')).toEqual(Option.some({ file: "client-exports.ts" }));
  expect(clientExports('{"file":"shared/choices.ts"}')).toEqual(Option.some({ file: "shared/choices.ts" }));
  expect(clientExports("null")).toEqual(Option.none());
  expect(() => decode(withoutBackendField("clientExports"))).toThrow(/clientExports/);
});

test("clientExports names a TypeScript module inside the package", () => {
  for (const file of ["", "client-exports", "client-exports.js", "client-exports.tsx", "client-exports.d.ts", "/choices.ts", "../choices.ts", "./choices.ts"]) {
    expect(() => decode(withBackend({ clientExports: JSON.stringify({ file }) }))).toThrow(/clientExports/);
  }
});

test("the generated JSON Schema offers afterDeploy and clientExports as an object or null, and says what each is for", () => {
  const document = JSON.stringify(Schema.toJsonSchemaDocument(PackageJsonSchema));
  expect(document).toContain('"description":"A function to run once the push succeeds, or null for none."');
  expect(document).toContain(
    '"description":"A module of the backend\'s own whose exports the client passes on beside `api`, such as the choices a validator accepts, or null for none."',
  );
});

test("clientPackageName is required and must be an npm package name", () => {
  expect(decode(COMPLETE_MANIFEST).jive["backend-convex"].clientPackageName).toBe("@example/server-client");
  expect(() => decode(withoutBackendField("clientPackageName"))).toThrow(/clientPackageName/);
  expect(() => decode(withBackend({ clientPackageName: '"Not A Name"' }))).toThrow(/clientPackageName/);
});

test("a plan-mode manifest without jive.cicd decodes with jive.backend-convex.credential", () => {
  const decoded = decodePlan(COMPLETE_PLAN_MANIFEST);
  expect(decoded.jive.cicd).toEqual(Option.none());
  expect(credentialSecretOf(decoded, "latest")).toEqual(Option.some("CONVEX_TEAM_ACCESS_TOKEN"));

  const withDeployKey = decodePlan({
    ...COMPLETE_PLAN_MANIFEST,
    backend: { ...COMPLETE_PLAN_MANIFEST.backend, credential: '"CONVEX_DEPLOY_KEY"' },
  });
  expect(credentialSecretOf(withDeployKey, "latest")).toEqual(Option.some("CONVEX_DEPLOY_KEY"));
});

const planWith = (credential: string, environments: object): PlanManifestText => ({
  ...COMPLETE_PLAN_MANIFEST,
  backend: { ...COMPLETE_PLAN_MANIFEST.backend, credential: JSON.stringify(credential), environments: JSON.stringify(environments) },
});

test("an environment deploys with its own credential when it names one, and every other with the package's", () => {
  const Preview = { ...EMPTY_ENVIRONMENT, credential: "CONVEX_TEAM_ACCESS_TOKEN" };
  const decoded = decodePlan(planWith("CONVEX_DEPLOY_KEY", { latest: EMPTY_ENVIRONMENT, Preview }));
  expect(credentialSecretOf(decoded, "Preview")).toEqual(Option.some("CONVEX_TEAM_ACCESS_TOKEN"));
  expect(credentialSecretOf(decoded, "latest")).toEqual(Option.some("CONVEX_DEPLOY_KEY"));
});

test("what a deploy key cannot do is refused for the environments that deploy with one, and for no other", () => {
  const domain = { domain: "api.example.com", destination: "convexCloud", canonical: true };
  const withDomain = { ...EMPTY_ENVIRONMENT, customDomains: [domain] };
  const DEPLOY_KEY = { credential: "CONVEX_DEPLOY_KEY" };
  const TEAM_TOKEN = { credential: "CONVEX_TEAM_ACCESS_TOKEN" };

  expect(() => decodePlan(planWith("CONVEX_TEAM_ACCESS_TOKEN", { latest: EMPTY_ENVIRONMENT, Preview: { ...EMPTY_ENVIRONMENT, ...DEPLOY_KEY } }))).toThrow(
    /Preview deployments need CONVEX_TEAM_ACCESS_TOKEN/,
  );
  expect(() => decodePlan(planWith("CONVEX_TEAM_ACCESS_TOKEN", { latest: { ...withDomain, ...DEPLOY_KEY } }))).toThrow(/"latest" declares custom domains/);
  expect(() => decodePlan(planWith("CONVEX_DEPLOY_KEY", { latest: withDomain, Staging: { ...withDomain, ...TEAM_TOKEN } }))).toThrow(
    /"latest" declares custom domains/,
  );
  expect(() => decodePlan(planWith("CONVEX_DEPLOY_KEY", { latest: EMPTY_ENVIRONMENT, Staging: { ...withDomain, ...TEAM_TOKEN } }))).not.toThrow();
});

test("an environment's own credential must be one of the two, and does not stand in for the package's", () => {
  const Preview = { ...EMPTY_ENVIRONMENT, credential: "CONVEX_TEAM_ACCESS_TOKEN" };
  expect(() => decodePlan(planWith("CONVEX_DEPLOY_KEY", { latest: { ...EMPTY_ENVIRONMENT, credential: "NPM_TOKEN" } }))).toThrow(/credential/);
  const { backend } = planWith("CONVEX_DEPLOY_KEY", { latest: EMPTY_ENVIRONMENT, Preview });
  expect(() => decodePlan({ ...COMPLETE_PLAN_MANIFEST, backend: Record.remove(backend, "credential") })).toThrow(/jive\.backend-convex\.credential must be/);
});

test("an environment's own credential is refused beside jive.cicd, which gives every deploy job the same secrets", () => {
  const Preview = { ...EMPTY_ENVIRONMENT, credential: "CONVEX_TEAM_ACCESS_TOKEN" };
  expect(() => decode({ ...withEnvironments({ latest: EMPTY_ENVIRONMENT, Preview }), previews: true })).toThrow(
    /"Preview" has a credential of its own, which needs jive\.cicd removed/,
  );
});

const USAGE_LIMITS = { functionCalls: 400_000, databaseIoGb: 2, dataEgressGb: 3 };
const previewLimitedTo = (usageLimits: object) =>
  decodePlan(planWith("CONVEX_TEAM_ACCESS_TOKEN", { latest: EMPTY_ENVIRONMENT, Preview: { ...EMPTY_ENVIRONMENT, usageLimits } }));

test("Preview can name its usage limits, all three together, and a manifest that names none stays valid", () => {
  const usageLimitsOf = (packageJson: PackageJson) => Option.map(Record.get(packageJson.jive["backend-convex"].environments, "Preview"), (e) => e.usageLimits);
  expect(usageLimitsOf(previewLimitedTo(USAGE_LIMITS))).toEqual(Option.some(Option.some(USAGE_LIMITS)));
  expect(usageLimitsOf(decodePlan(planWith("CONVEX_TEAM_ACCESS_TOKEN", { Preview: EMPTY_ENVIRONMENT })))).toEqual(Option.some(Option.none()));
  expect(() => previewLimitedTo(Record.remove(USAGE_LIMITS, "databaseIoGb"))).toThrow(/databaseIoGb/);
});

test("a usage limit is a whole number of at least 1, since Convex takes no other", () => {
  for (const limit of [0.1, 1.5, 0, -1]) expect(() => previewLimitedTo({ ...USAGE_LIMITS, databaseIoGb: limit })).toThrow(/databaseIoGb/);
});

test("no environment but Preview can have usage limits, since reaching one turns its deployment off", () => {
  expect(() => decodePlan(planWith("CONVEX_TEAM_ACCESS_TOKEN", { latest: { ...EMPTY_ENVIRONMENT, usageLimits: USAGE_LIMITS } }))).toThrow(
    /"latest" cannot have usageLimits/,
  );
});

test("the generated JSON Schema says what a preview gets without usage limits", () => {
  expect(JSON.stringify(Schema.toJsonSchemaDocument(PackageJsonSchema))).toContain(
    "Without it, a preview gets 50000 function calls, 1 GB of database use and 1 GB of egress.",
  );
});

test("a plan-mode manifest without jive.cicd requires jive.backend-convex.credential", () => {
  expect(() =>
    decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: Record.remove(COMPLETE_PLAN_MANIFEST.backend, "credential"),
    }),
  ).toThrow(/jive\.backend-convex\.credential must be "CONVEX_TEAM_ACCESS_TOKEN" or "CONVEX_DEPLOY_KEY"/);
});

test("a plan-mode manifest with CONVEX_DEPLOY_KEY rejects Preview environments and custom domains", () => {
  expect(() =>
    decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: {
        ...COMPLETE_PLAN_MANIFEST.backend,
        credential: '"CONVEX_DEPLOY_KEY"',
        environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }),
      },
    }),
  ).toThrow(/Preview deployments need CONVEX_TEAM_ACCESS_TOKEN/);

  const domain = { domain: "api.example.com", destination: "convexCloud", canonical: true };
  expect(() =>
    decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: {
        ...COMPLETE_PLAN_MANIFEST.backend,
        credential: '"CONVEX_DEPLOY_KEY"',
        environments: JSON.stringify({ latest: { ...EMPTY_ENVIRONMENT, customDomains: [domain] } }),
      },
    }),
  ).toThrow(/"latest" declares custom domains, which need CONVEX_TEAM_ACCESS_TOKEN/);
});

test("a transitional manifest with both jive.cicd and jive.backend-convex.credential rejects conflicting credentials", () => {
  expect(() =>
    decode({
      ...COMPLETE_MANIFEST,
      requiredSecrets: ["CONVEX_TEAM_ACCESS_TOKEN"],
      backend: { ...COMPLETE_MANIFEST.backend, credential: '"CONVEX_DEPLOY_KEY"' },
    }),
  ).toThrow(/credential is "CONVEX_DEPLOY_KEY", but jive\.cicd\.requiredSecrets lists "CONVEX_TEAM_ACCESS_TOKEN"/);
});

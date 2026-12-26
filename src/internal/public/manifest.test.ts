import { expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { COMPLETE_MANIFEST, EMPTY_ENVIRONMENT, manifestText, type ManifestText } from "./manifest-text.test";
import { PackageJsonSchema } from "./manifest";

const decode = (manifest: ManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(manifestText(manifest));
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
  expect(decode(previewing).jive.cicd.deploy.previews).toBe(true);
});

test("provisionWithJive is required: null publishes the client as before, { serverUrl } provisions it first", () => {
  expect(decode(withBackend({ provisionWithJive: '{"serverUrl":"https://api.jive.sh"}' })).jive["backend-convex"].provisionWithJive).toEqual(
    Option.some({ serverUrl: "https://api.jive.sh" }),
  );
  expect(decode(withBackend({ provisionWithJive: "null" })).jive["backend-convex"].provisionWithJive).toEqual(Option.none());
  expect(() => decode(withoutBackendField("provisionWithJive"))).toThrow(/provisionWithJive/);
});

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

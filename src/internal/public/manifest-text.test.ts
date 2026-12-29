/**
 * The package.json of a package that extends this abstract, as the text its file holds, so that a test can write a
 * setting's JSON null the way the file does. A test spreads `COMPLETE_MANIFEST` and changes what it is about.
 *
 * This file holds no test. The build leaves only `.test.ts` files out of the published package, hence its name.
 */
export interface ManifestText {
  /** Top-level fields beside `jive`, each as its JSON text. */
  readonly fields: Readonly<Record<string, string>>;
  readonly branches: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly previews: boolean;
  readonly requiredSecrets: ReadonlyArray<string>;
  /** The fields of `jive["backend-convex"]`, each as its JSON text. */
  readonly backend: Readonly<Record<string, string>>;
}

export const EMPTY_ENVIRONMENT = { environmentVariables: {}, customDomains: [] };

const HOOKS = ["get-config", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"];
const PLAN_HOOKS = ["build:plan", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"];

export interface PlanManifestText {
  /** Top-level fields beside `jive`, each as its JSON text. */
  readonly fields: Readonly<Record<string, string>>;
  /** The fields of `jive["backend-convex"]`, each as its JSON text. */
  readonly backend: Readonly<Record<string, string>>;
}

/** Deploys one environment, `latest`, with a team access token, and sets nothing optional. */
export const COMPLETE_MANIFEST: ManifestText = {
  fields: {
    $schema: '"./package.schema.json"',
    name: '"@example/server"',
    version: '"0.1.0"',
    license: '"MIT"',
    scripts: JSON.stringify(Object.fromEntries(HOOKS.map((hook) => [`jive:cicd:${hook}`, "x"]))),
    dependencies: '{"convex":"^1.48.0"}',
  },
  branches: { main: ["latest"] },
  previews: false,
  requiredSecrets: ["CONVEX_TEAM_ACCESS_TOKEN"],
  backend: {
    team: "551884",
    project: '"example"',
    region: '"aws-us-east-1"',
    environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT }),
    clientPackageName: '"@example/server-client"',
    clientExports: "null",
    afterDeploy: "null",
  },
};

const object = (fields: Readonly<Record<string, string>>) =>
  `{${Object.entries(fields)
    .map(([name, text]) => `${JSON.stringify(name)}:${text}`)
    .join(",")}}`;

export const COMPLETE_PLAN_MANIFEST: PlanManifestText = {
  fields: {
    $schema: '"./package.schema.json"',
    name: '"@example/server"',
    version: '"0.1.0"',
    license: '"MIT"',
    scripts: JSON.stringify(Object.fromEntries(PLAN_HOOKS.map((hook) => [`jive:cicd:${hook}`, "x"]))),
    dependencies: '{"convex":"^1.48.0"}',
  },
  backend: {
    team: "551884",
    project: '"example"',
    region: '"aws-us-east-1"',
    environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT }),
    clientPackageName: '"@example/server-client"',
    clientExports: "null",
    afterDeploy: "null",
    credential: '"CONVEX_TEAM_ACCESS_TOKEN"',
  },
};

export function manifestText(manifest: ManifestText): string {
  const cicd = {
    deploy: { verb: "Deploy to", branches: manifest.branches, previews: manifest.previews, sequentially: true },
    runsOnPullRequests: true,
    runsOn: "ubuntu-latest",
    requiredSecrets: manifest.requiredSecrets,
  };
  return object({ ...manifest.fields, jive: object({ cicd: JSON.stringify(cicd), "backend-convex": object(manifest.backend) }) });
}

export function planManifestText(manifest: PlanManifestText): string {
  return object({ ...manifest.fields, jive: object({ "backend-convex": object(manifest.backend) }) });
}

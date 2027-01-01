import { Array as Arr, Option, Record, Schema, SchemaTransformation, pipe } from "effect";
import { PREVIEW_BRANCH_TAG_PREFIX, PREVIEW_ENVIRONMENT, isEnvironment, makeJivePackageJsonSchema, type CicdConfig } from "jive-abstract-library";

/**
 * The shape a Convex backend package's package.json must have: the fields every Jive package has, plus the
 * `jive["backend-convex"]` block this abstract owns. Every field is required, as with `jive.cicd`: the
 * schema is how an author learns what is configurable, so nothing is defaulted at deploy time.
 */

/** The block's key under `jive`, which is also this abstract's kind. */
export const BACKEND_CONVEX_KEY = "backend-convex";

/**
 * The two credentials an environment can deploy with. The package names one for all of them, and an environment can name
 * the other for itself; under legacy `jive.cicd`, `requiredSecrets` lists exactly one for all. A team access token
 * reaches the Management API, so the hooks create the project and deployments and manage custom domains
 * (https://docs.convex.dev/management-api#authorization). A production deploy key names one existing deployment
 * and reaches only it (https://docs.convex.dev/cli/deploy-key-types#production-deploy-keys).
 */
export const TEAM_ACCESS_TOKEN_SECRET = "CONVEX_TEAM_ACCESS_TOKEN";
export const DEPLOY_KEY_SECRET = "CONVEX_DEPLOY_KEY";
export const ConvexCredentialSecretSchema = Schema.Literals([TEAM_ACCESS_TOKEN_SECRET, DEPLOY_KEY_SECRET]).annotate({
  description:
    'Convex credential secret name ("CONVEX_TEAM_ACCESS_TOKEN" for a team token reaching the Management API, or "CONVEX_DEPLOY_KEY" for a production deploy key targeting one deployment). Required when jive.cicd is omitted.',
});
export type ConvexCredentialSecret = typeof ConvexCredentialSecretSchema.Type;
const CREDENTIAL_SECRETS: ReadonlyArray<ConvexCredentialSecret> = [TEAM_ACCESS_TOKEN_SECRET, DEPLOY_KEY_SECRET];

/** The secrets the pipeline passes to the package's hooks; a manifest that leaves the list out names none. */
export function requiredSecretsOf(cicd: CicdConfig): ReadonlyArray<string> {
  return Option.getOrElse(Option.fromUndefinedOr(cicd.requiredSecrets), () => []);
}

/** The credential secrets a package lists in legacy `jive.cicd.requiredSecrets`; a valid legacy manifest lists exactly one. */
export function listedCredentialSecrets(cicd: CicdConfig): ReadonlyArray<ConvexCredentialSecret> {
  const requiredSecrets = requiredSecretsOf(cicd);
  return CREDENTIAL_SECRETS.filter((secret) => requiredSecrets.includes(secret));
}

/**
 * Words Convex refuses as a deployment reference (Management API, `PlatformUpdateDeploymentArgs.reference`).
 * An environment's deployment reference is its name in lowercase, so these cannot be environment names.
 */
const CONVEX_RESERVED_REFERENCES: ReadonlyArray<string> = ["prod", "dev", "cloud", "local", "default", "name", "new", "existing", "deployment", "preview"];

/**
 * Convex's rule for a deployment reference, applied to the lowercased environment name. `/` is allowed by
 * Convex but not here, since it would let `a/b` and a branch-like name collide with preview references.
 */
function deploymentReferenceProblem(environment: string): Option.Option<string> {
  const reference = environment.toLowerCase();
  if (!/^[a-z0-9-]{3,100}$/.test(reference)) {
    return Option.some(`"${environment}" cannot name a Convex deployment: lowercased, it must be 3 to 100 letters, digits or "-"`);
  }
  if (CONVEX_RESERVED_REFERENCES.includes(reference)) {
    return Option.some(`"${environment}" is a word Convex reserves for deployment references`);
  }
  if (/^[a-z]+-[a-z]+-[0-9]+$/.test(reference)) {
    return Option.some(`"${environment}" looks like a Convex deployment name (like happy-otter-123), which Convex refuses as a reference`);
  }
  if (reference.startsWith("local-")) {
    return Option.some(`"${environment}" starts with "local-", which Convex refuses as a reference`);
  }
  if (reference.startsWith(PREVIEW_BRANCH_TAG_PREFIX)) {
    return Option.some(`"${environment}" starts with "${PREVIEW_BRANCH_TAG_PREFIX}", which tags the preview clients of a branch`);
  }
  return Option.none();
}

const EnvironmentVariableName = Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,255}$/)).annotate({
  description: "A Convex environment variable name: starts with a letter, then letters, digits or underscores, at most 256 characters.",
});

const GeneratedValue = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("randomBytes"),
    bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(16)).annotate({
      description: "How many cryptographically random bytes to generate.",
    }),
    prefix: Schema.String.annotate({
      description: 'Text written before the base64 of the bytes, e.g. "1:" for a key version. "" for none.',
    }),
  }).annotate({ description: "Random bytes, standard base64, after `prefix`." }),
  Schema.Struct({
    type: Schema.Literal("es256KeyPair"),
    publicJwksVariable: EnvironmentVariableName.annotate({
      description:
        "Variable that receives the matching public key as a JWKS data URI, the form Convex's customJwt `jwks` accepts. Generated together with the private key.",
    }),
  }).annotate({ description: "An ES256 (P-256) private key as a JWK JSON string, for signing JWTs Convex's customJwt auth verifies." }),
]);
export type GeneratedValue = typeof GeneratedValue.Type;

const EnvironmentVariable = Schema.Union([
  Schema.Struct({
    value: Schema.String.annotate({ description: "Set on every deploy; a value changed on the deployment by hand is overwritten." }),
  }),
  Schema.Struct({
    generateOnce: GeneratedValue.annotate({
      description:
        "Generated on the first deploy that finds the variable absent, then never touched again. If the deployment's variables cannot be read, the deploy stops rather than risk replacing a key in use.",
    }),
  }),
  Schema.Struct({
    fromSecret: Schema.NonEmptyString.annotate({
      description:
        "The name of a deploy secret, which jive.cicd.requiredSecrets must list: its value is written on every deploy, never logged. For a credential the backend itself uses, such as a Convex team access token.",
    }),
  }),
]);
export type EnvironmentVariable = typeof EnvironmentVariable.Type;

const RequestDestination = Schema.Literals(["convexCloud", "convexSite"]).annotate({
  description: '"convexCloud" serves the Convex client API (queries, mutations, subscriptions); "convexSite" serves HTTP actions.',
});
export type RequestDestination = typeof RequestDestination.Type;

const CustomDomain = Schema.Struct({
  domain: Schema.NonEmptyString.check(Schema.isPattern(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)).annotate({
    description:
      'A hostname you control, e.g. "api.example.com". On deploy, its DNS records (a CNAME to convex.domains and a verification TXT at _convex_domains.<domain>) are reconciled through the organization\'s domain-host connector, and the deploy reports whether Convex has verified them.',
  }),
  destination: RequestDestination,
  canonical: Schema.Boolean.annotate({
    description:
      "If true, once Convex has verified the domain it becomes the deployment's canonical URL for its destination (CONVEX_CLOUD_URL or CONVEX_SITE_URL), and the published client connects through it. At most one per destination.",
  }),
});
export type CustomDomain = typeof CustomDomain.Type;

/** A limit as Convex takes one: a whole number of its metric's unit, at least 1 (https://docs.convex.dev/deployment-api/create-usage-limit). */
const UsageLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** What one deployment may use in a calendar month, by Convex's own names for what it measures. */
const UsageLimits = Schema.Struct({
  functionCalls: UsageLimit.annotate({
    description:
      "Function calls a month. Convex takes no database limit under 1 GB, so this is what keeps a preview's database use small: 50000 calls that each read or write 2 KB use 100 MB.",
  }),
  databaseIoGb: UsageLimit.annotate({ description: "GB read from and written to the database a month, a whole number: 1 is the least Convex takes." }),
  dataEgressGb: UsageLimit.annotate({ description: "GB of data egress a month, a whole number: 1 is the least Convex takes." }),
});
export type UsageLimits = typeof UsageLimits.Type;

/** The limits of a preview deployment whose package names none. */
export const DEFAULT_PREVIEW_USAGE_LIMITS: UsageLimits = { functionCalls: 50_000, databaseIoGb: 1, dataEgressGb: 1 };

const EnvironmentConfig = Schema.Struct({
  environmentVariables: Schema.Record(EnvironmentVariableName, EnvironmentVariable).annotate({
    description: "Variables this package owns on the environment's deployment. Variables set elsewhere are left alone and listed by name in the deploy log.",
  }),
  customDomains: Schema.Array(CustomDomain).annotate({
    description:
      "Domains served by this environment's deployment. A domain absent from this list is never deleted, only reported. Must be empty for Preview, since a domain points at one deployment.",
  }),
  credential: Schema.OptionFromOptionalKey(
    ConvexCredentialSecretSchema.annotate({
      description:
        'Convex credential secret name for this environment alone, when it differs from the `credential` of the package. No other deploy job lists it. "CONVEX_TEAM_ACCESS_TOKEN" on Preview gives pull requests preview deployments while production keeps CONVEX_DEPLOY_KEY.',
    }),
  ),
  usageLimits: Schema.OptionFromOptionalKey(
    UsageLimits.annotate({
      description: `Only for Preview: what each preview deployment may use in a calendar month (UTC) before Convex turns that deployment off until the next one. Every deploy sets it before pushing code. Without it, a preview gets ${DEFAULT_PREVIEW_USAGE_LIMITS.functionCalls} function calls, ${DEFAULT_PREVIEW_USAGE_LIMITS.databaseIoGb} GB of database use and ${DEFAULT_PREVIEW_USAGE_LIMITS.dataEgressGb} GB of egress.`,
    }),
  ),
});
export type EnvironmentConfig = typeof EnvironmentConfig.Type;

const AfterDeploy = Schema.Struct({
  function: Schema.NonEmptyString.annotate({
    description: 'A Convex function, e.g. "deploys:record", run after every push with {"sourceCommitSha": string, "environment": string}. May be internal.',
  }),
});

const ClientExports = Schema.Struct({
  file: Schema.NonEmptyString.check(Schema.isPattern(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ts$/)).annotate({
    description:
      'Path from the package root of the TypeScript module, e.g. "client-exports.ts". The client ships it alone, so it imports nothing; the backend\'s functions may import it.',
  }),
});

/** `Schema.OptionFromNullOr` spelled out, since a description on the Option never reaches the generated JSON Schema. */
const settingOrNull = <S extends Schema.Constraint>(setting: S, description: string) =>
  pipe(Schema.NullOr(setting).annotate({ description }), Schema.decodeTo(Schema.Option(Schema.toType(setting)), SchemaTransformation.optionFromNullOr()));

/** The `jive["backend-convex"]` block. */
export const BackendConvexSchema = Schema.Struct({
  team: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
    description:
      "Numeric id of the Convex team that owns the project; the Management API takes ids, not slugs. CONVEX_TEAM_ACCESS_TOKEN must be a token for this team, or CONVEX_DEPLOY_KEY a production deploy key of a deployment in it.",
  }),
  project: Schema.NonEmptyString.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)).annotate({
    description:
      "Slug of the Convex project this package deploys to. Created with this name on the first deploy if absent (with CONVEX_TEAM_ACCESS_TOKEN; with CONVEX_DEPLOY_KEY it must already exist).",
  }),
  region: Schema.NonEmptyString.annotate({
    description:
      'Region new deployments are created in, e.g. "aws-us-east-1". Applies only when a deployment is created; an existing deployment stays where it is.',
  }),
  environments: Schema.Record(Schema.String, EnvironmentConfig).annotate({
    description:
      'One entry per deploy target: every environment named in jive.cicd.deploy.branches, plus "Preview" when jive.cicd.deploy.previews is true, and nothing else. Each environment is its own Convex deployment, referenced by the environment name in lowercase.',
  }),
  clientPackageName: Schema.NonEmptyString.check(Schema.isPattern(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/)).annotate({
    description:
      'npm name the generated client is published under, e.g. "@example/server-client". Callers install it to get the typed `api` and the deployment URL.',
  }),
  clientExports: settingOrNull(
    ClientExports,
    "A module of the backend's own whose exports the client passes on beside `api`, such as the choices a validator accepts, or null for none.",
  ),
  afterDeploy: settingOrNull(AfterDeploy, "A function to run once the push succeeds, or null for none."),
  credential: Schema.OptionFromOptionalKey(ConvexCredentialSecretSchema),
});
export type BackendConvexConfig = typeof BackendConvexSchema.Type;

function legacyTargetsProblems(backend: BackendConvexConfig, deployTargets: ReadonlyArray<string>, previews: boolean): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const names = Object.keys(backend.environments);
  const expected = [...deployTargets, ...(previews ? ["Preview"] : [])];

  for (const target of expected) {
    if (!names.includes(target)) problems.push(`jive.${BACKEND_CONVEX_KEY}.environments has no entry for "${target}", a deploy target`);
  }
  for (const name of names) {
    if (!expected.includes(name)) problems.push(`jive.${BACKEND_CONVEX_KEY}.environments."${name}" is not a deploy target in jive.cicd.deploy`);
  }
  return problems;
}

function environmentShapeProblems(backend: BackendConvexConfig): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const environments = Object.entries(backend.environments);

  const seen = new Map<string, string>();
  for (const [name, config] of environments) {
    const lower = name.toLowerCase();
    const maybeClash = Option.fromUndefinedOr(seen.get(lower));
    if (Option.isSome(maybeClash)) problems.push(`environments "${maybeClash.value}" and "${name}" would share one Convex deployment`);
    seen.set(lower, name);

    if (isEnvironment(name, PREVIEW_ENVIRONMENT)) {
      if (config.customDomains.length > 0) problems.push(`"${name}" cannot have custom domains: there is one preview deployment per pull request`);
    } else {
      problems.push(...Option.toArray(deploymentReferenceProblem(name)));
      if (Option.isSome(config.usageLimits)) problems.push(`"${name}" cannot have usageLimits: only a Preview may be turned off for reaching one`);
    }

    for (const destination of ["convexCloud", "convexSite"] as const) {
      const canonical = config.customDomains.filter((d) => d.canonical && d.destination === destination);
      if (canonical.length > 1) problems.push(`"${name}" marks ${canonical.length} ${destination} domains canonical; at most one can be`);
    }

    const declared = Object.keys(config.environmentVariables);
    for (const [variable, spec] of Object.entries(config.environmentVariables)) {
      if ("generateOnce" in spec && spec.generateOnce.type === "es256KeyPair") {
        const publicVariable = spec.generateOnce.publicJwksVariable;
        if (declared.includes(publicVariable)) {
          problems.push(`"${name}": ${publicVariable} is written by ${variable}'s key pair, so it cannot also be declared`);
        }
      }
    }
  }
  return problems;
}

/**
 * What a production deploy key cannot do, since only the Management API, which takes a team access token, can:
 * create a preview deployment per pull request, or add custom domains. `environments` are the ones deploying with a key.
 */
function deployKeyProblems(environments: BackendConvexConfig["environments"], previews: boolean, hasLegacyCicd: boolean): ReadonlyArray<string> {
  const problems: Array<string> = [];
  if (previews) {
    problems.push(
      hasLegacyCicd
        ? `jive.cicd.deploy.previews needs ${TEAM_ACCESS_TOKEN_SECRET}: a ${DEPLOY_KEY_SECRET} cannot create preview deployments`
        : `Preview deployments need ${TEAM_ACCESS_TOKEN_SECRET}: a ${DEPLOY_KEY_SECRET} cannot create preview deployments. Preview can name it as its own credential`,
    );
  }
  for (const [name, config] of Object.entries(environments)) {
    if (config.customDomains.length > 0) {
      problems.push(
        `"${name}" declares custom domains, which need ${TEAM_ACCESS_TOKEN_SECRET}: a ${DEPLOY_KEY_SECRET} cannot reach the Management API that adds them`,
      );
    }
  }
  return problems;
}

/** A `fromSecret` naming a secret the pipeline never exports: only `requiredSecrets` reach the deploy job. */
function unlistedSecretProblems(backend: BackendConvexConfig, requiredSecrets: ReadonlyArray<string>): ReadonlyArray<string> {
  return Object.entries(backend.environments).flatMap(([name, config]) =>
    Object.entries(config.environmentVariables).flatMap(([variable, spec]) =>
      "fromSecret" in spec && !requiredSecrets.includes(spec.fromSecret)
        ? [`"${name}": ${variable} comes from the secret ${spec.fromSecret}, which jive.cicd.requiredSecrets must list`]
        : [],
    ),
  );
}

/**
 * An environment's own credential beside `jive.cicd`, whose one `requiredSecrets` list reaches every deploy job: each
 * job would hold both credentials, which every hook refuses.
 */
function legacyCredentialProblems(backend: BackendConvexConfig): ReadonlyArray<string> {
  return Object.entries(backend.environments).flatMap(([name, config]) =>
    Option.isSome(config.credential)
      ? [`"${name}" has a credential of its own, which needs jive.cicd removed: jive.cicd.requiredSecrets gives every deploy job the same secrets`]
      : [],
  );
}

/** The credential an environment deploys with: its own, or else the package's. */
const declaredCredential = (backend: BackendConvexConfig, config: EnvironmentConfig): Option.Option<ConvexCredentialSecret> =>
  Option.orElse(config.credential, () => backend.credential);

/**
 * The whole package.json. Checks that span `jive.cicd` (when present) and this abstract's block run here, at decode:
 * an environment the pipeline would deploy with no configuration, or configuration nothing deploys, fails `build-plan`
 * (or legacy `get-config`) instead of a deploy.
 */
export const PackageJsonSchema = makeJivePackageJsonSchema({ [BACKEND_CONVEX_KEY]: BackendConvexSchema }).check(
  Schema.makeFilter((packageJson) => {
    const maybeCicd = packageJson.jive.cicd;
    const backend = packageJson.jive[BACKEND_CONVEX_KEY];
    if (Option.isSome(maybeCicd)) {
      const cicd = maybeCicd.value;
      const credentials = listedCredentialSecrets(cicd);
      const maybeListed = credentials.length === 1 ? Arr.head(credentials) : Option.none();
      const credentialMismatch =
        Option.isSome(backend.credential) && Option.isSome(maybeListed) && backend.credential.value !== maybeListed.value
          ? [`jive.${BACKEND_CONVEX_KEY}.credential is "${backend.credential.value}", but jive.cicd.requiredSecrets lists "${maybeListed.value}"`]
          : [];
      const problems = [
        ...legacyTargetsProblems(backend, [...new Set(Object.values(cicd.deploy.branches).flat())], cicd.deploy.previews),
        ...environmentShapeProblems(backend),
        ...(credentials.length === 1
          ? []
          : [
              `jive.cicd.requiredSecrets must include exactly one of ${TEAM_ACCESS_TOKEN_SECRET} and ${DEPLOY_KEY_SECRET}, the credential every deploy hook uses; it lists ${credentials.length === 0 ? "neither" : "both"}`,
            ]),
        ...credentialMismatch,
        ...legacyCredentialProblems(backend),
        ...(Option.contains(maybeListed, DEPLOY_KEY_SECRET) ? deployKeyProblems(backend.environments, cicd.deploy.previews, true) : []),
        ...unlistedSecretProblems(backend, requiredSecretsOf(cicd)),
      ];
      return problems.length === 0 ? true : problems.join("\n");
    }

    const withDeployKey = Record.filter(backend.environments, (config) => Option.contains(declaredCredential(backend, config), DEPLOY_KEY_SECRET));
    const previewsWithDeployKey = Object.keys(withDeployKey).some((name) => isEnvironment(name, PREVIEW_ENVIRONMENT));
    const problems = [
      ...environmentShapeProblems(backend),
      ...(Option.isSome(backend.credential)
        ? []
        : [`jive.${BACKEND_CONVEX_KEY}.credential must be "${TEAM_ACCESS_TOKEN_SECRET}" or "${DEPLOY_KEY_SECRET}" when jive.cicd is omitted`]),
      ...deployKeyProblems(withDeployKey, previewsWithDeployKey, false),
    ];
    return problems.length === 0 ? true : problems.join("\n");
  }),
);
export type PackageJson = typeof PackageJsonSchema.Type;

/**
 * The Convex credential secret `environment` deploys with: its own `credential`, else the package's
 * (`jive["backend-convex"].credential`), else the one legacy `jive.cicd.requiredSecrets` lists.
 */
export function credentialSecretOf(packageJson: PackageJson, environment: string): Option.Option<ConvexCredentialSecret> {
  const backend = packageJson.jive[BACKEND_CONVEX_KEY];
  const maybeDeclared = Option.match(Record.get(backend.environments, environment), {
    onNone: () => backend.credential,
    onSome: (config) => declaredCredential(backend, config),
  });
  if (Option.isSome(maybeDeclared)) return maybeDeclared;
  return Option.flatMap(packageJson.jive.cicd, (cicd) => {
    const listed = listedCredentialSecrets(cicd);
    return listed.length === 1 ? Arr.head(listed) : Option.none();
  });
}

/** The `jive` block `get-config` prints. */
export const JivePackageConfig = PackageJsonSchema.fields.jive;

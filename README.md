# jive-abstract-backend-convex

A Jive abstract for [Convex](https://www.convex.dev) backends. A package that extends it gets its CI/CD from
Jive's reusable pipeline with no workflow code of its own. Each deploy produces two outputs from the same
commit:

- **The functions**, pushed to one Convex deployment per environment.
- **The client**, published to npm under the name set in `clientPackageName`, carrying the generated `api`, the URL of
  that environment's deployment and any [exports of the backend's own](#the-backends-own-exports). Callers install the
  client and connect without configuring a URL, and its version names the deploy it matches.

The abstract itself is an ordinary library: it builds and publishes through
[`jive-abstract-library`](https://github.com/jive-sh/jive-abstract-library).

## Vocabulary

- **Environment**: a deploy target declared in `jive["backend-convex"].environments` (for example `latest` or `Staging`,
  deployed on `main`), plus `Preview` when declared for pull requests and manual runs on non-`main` branches. See Jive's
  [CI/CD contract](https://github.com/jive-sh/jive/blob/main/CICD_API.md).
- **Deployment**: a Convex backend instance in a project. Every named environment gets its own production-type
  deployment whose [reference](https://docs.convex.dev/production/multiple-deployments) is the environment name
  in lowercase. `Preview` gets a [preview deployment](https://docs.convex.dev/production/multiple-deployments#preview)
  per pull request (`pr-<number>`), [limited in what it can use and deleted 3 days after its last deploy](#what-a-preview-can-use).
- **Credential**: what every hook authenticates to Convex with. A package sets `jive["backend-convex"].credential` to
  one of two secret names (or, during legacy `jive.cicd` transition, lists exactly one in `jive.cicd.requiredSecrets`),
  and that one is used, except by an environment that [names its own](#previews-beside-a-production-deploy-key):
  - **Team access token** (`CONVEX_TEAM_ACCESS_TOKEN`): a Convex [team token](https://docs.convex.dev/management-api#authorization),
    the only credential the Management API takes. The hooks create the project and deployments, add custom domains,
    and for each push mint a [deploy key](https://docs.convex.dev/cli/deploy-key-types) for that one deployment,
    deleted when the push finishes and expiring on its own after 35 minutes regardless.
  - **Production deploy key** (`CONVEX_DEPLOY_KEY`): a key of the form `prod:<deployment-name>|…` that "grants
    permissions to deploy code to" one deployment ([production deploy keys](https://docs.convex.dev/cli/deploy-key-types#production-deploy-keys)),
    made in the Convex dashboard under that deployment's settings, where you "choose which actions it's allowed to
    perform" ([from the dashboard](https://docs.convex.dev/cli/deploy-key-types#from-the-dashboard)). It reaches that
    deployment's own API too ([authorization](https://docs.convex.dev/deployment-platform-api#authorization)), but
    not the Management API, so the deployment must already exist and an environment that uses the key can't be
    `Preview` or have custom domains (see below).

## Extending it

```jsonc
{
  "$schema": "./package.schema.json",
  "name": "@example/server",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "jive:cicd:build:plan": "jive-backend-convex cicd build-plan",
    "jive:cicd:build": "jive-backend-convex cicd build",
    "jive:cicd:audit": "jive-backend-convex cicd audit",
    "jive:cicd:deploy:plan": "jive-backend-convex cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-backend-convex cicd upload-artifacts",
    "jive:cicd:deploy": "jive-backend-convex cicd deploy",
    "dev": "jive-backend-convex dev"
  },
  "dependencies": { "convex": "^1.48.0", "effect": "^4.0.0" },
  "devDependencies": {
    "jive-abstract-backend-convex": "^0.16.0", "@types/bun": "^1.3.14", "@types/node": "^22", "typescript": "^5.9.3"
  },
  "jive": {
    "backend-convex": {
      "team": 551884,
      "project": "example-server",
      "clientPackageName": "@example/server-client",
      "clientExports": null,
      "region": "aws-us-east-1",
      "credential": "CONVEX_TEAM_ACCESS_TOKEN", // or "CONVEX_DEPLOY_KEY"
      "environments": {
        "latest": {
          "environmentVariables": {
            "WEBSITE_DOMAIN": { "value": "example.com" },
            "CONNECTION_KEY": { "generateOnce": { "type": "randomBytes", "bytes": 32, "prefix": "1:" } },
            "JWT_PRIVATE_KEY": { "generateOnce": { "type": "es256KeyPair", "publicJwksVariable": "JWT_JWKS" } }
          },
          "customDomains": [
            { "domain": "api.example.com", "destination": "convexCloud", "canonical": true }
          ]
        }
      },
      "afterDeploy": { "function": "deploys:record" }
    }
  }
}
```

and a `convex.json` asking for static code generation, so the client's types stand alone without the
backend's source ([convex.json](https://docs.convex.dev/config/convex.json)):

```json
{ "codegen": { "staticApi": true, "staticDataModel": true } }
```

and a `tsconfig.json` of one line, which the audit type-checks the whole package with
([what the audit needs](#what-the-audit-needs)):

```json
{ "extends": "jive-abstract-backend-convex/tsconfig.package.json" }
```

Commit `convex/_generated`, as Convex recommends: `build` typechecks against it, and code generation needs a
deployment, which `build` does not have.

`package.schema.json` is generated by `bun run jive:cicd:build` (which also ensures `"$schema": "./package.schema.json"`
in `package.json`) and `jive-backend-convex dev` and should be gitignored; the editor uses it to validate the manifest as
you type. Every field is required, so the schema lists everything configurable.

### The `backend-convex` block

| Field | Meaning |
| --- | --- |
| `team` | Numeric id of the Convex team. The Management API takes ids, not slugs. |
| `project` | Slug of the project; created with that name on the first deploy (with a team access token; with a deploy key it must exist). |
| `clientPackageName` | The npm name the client is published under, such as `@example/server-client`. Its version check and its publish both use this name. |
| `clientExports` | `{ "file": "client-exports.ts" }`, a module of the backend whose exports the client passes on ([below](#the-backends-own-exports)), or `null` for none. Required since 0.9.0. |
| `region` | Region for deployments the abstract creates. An existing deployment never moves. |
| `credential` | `"CONVEX_TEAM_ACCESS_TOKEN"` or `"CONVEX_DEPLOY_KEY"`, for every environment that names none of its own. Required when `jive.cicd` is omitted. |
| `environments` | One entry per deploy environment. Non-`Preview` entries deploy sequentially on `main` pushes and manual runs; a `Preview` entry deploys on pull requests and manual runs on non-`main` branches. (When legacy `jive.cicd` is still present, entries must match `jive.cicd.deploy.branches` and `previews`.) |
| `environments.*.environmentVariables` | `{ "value": "…" }` is written on every deploy. `{ "generateOnce": … }` is generated only when the deployment provably lacks it (below). `{ "fromSecret": "<SECRET>" }` writes that deploy secret's value on every deploy where it differs, never logging it; unified `deploy-plan` automatically includes each declared `fromSecret` in that environment's `requiredSecrets` (under legacy `jive.cicd`, `jive.cicd.requiredSecrets` must list it), and a job without it fails the deploy. It is for a credential the backend itself uses, such as `-sh/server`'s Convex team access token. Variables not declared here are left alone and listed by name in the log. |
| `environments.*.customDomains` | `domain`, `destination` (`convexCloud` for the client API, `convexSite` for HTTP actions, see [custom domains](https://docs.convex.dev/production/custom-domains)) and `canonical`. Must be empty for `Preview`. |
| `environments.*.credential` | Optional. The credential this environment deploys with instead of the package's ([below](#previews-beside-a-production-deploy-key)). Not allowed beside legacy `jive.cicd`. |
| `environments.*.usageLimits` | Optional, and only for `Preview`: what each preview may use in a month before Convex turns it off ([below](#what-a-preview-can-use)). |
| `afterDeploy` | A function run after every push with `{ "sourceCommitSha", "environment" }`, or `null`. It may be internal. |

`generateOnce` types:

- `randomBytes`: `bytes` random bytes, standard base64, after `prefix`.
- `es256KeyPair`: a P-256 private key as JWK JSON in the declared variable, and its public half in
  `publicJwksVariable` as the JWKS data URI that Convex's
  [custom JWT provider](https://docs.convex.dev/auth/advanced/custom-jwt#server-side-integration) accepts in
  `auth.config.ts` (`jwks: process.env.JWT_JWKS`). Both share one `kid`, the key's RFC 7638 thumbprint.

## What each hook does

| Hook | Behavior |
| --- | --- |
| `build-plan` | Validates `package.json` and declares a `base` build task without secrets. |
| `build` | Writes `package.schema.json` (and sets `"$schema": "./package.schema.json"`), validates `package.json` (schema and cross-field rules), checks `convex.json` asks for static codegen, `convex` is a dependency and the `clientExports` module works on its own, and typechecks `convex/` with `tsc`. Accepts `JIVE_BUILD_TARGET=base` or unset and leaves `dist/` untouched. No push. |
| `audit` | Built on `jive-abstract-library`'s `defineAuditCommand`: validates `package.json` (schema and cross-field rules), verifies `"$schema": "./package.schema.json"` and that `package.schema.json` exists and matches the current generated schema, type-checks the whole package, runs affected tests, lints it, checks its formatting, and enforces the Convex query-scan rules on affected TypeScript files (or all files with `--all`, `JIVE_AUDIT_FULL=1`, or when no comparison baseline exists; [what the audit needs](#what-the-audit-needs)). Accepts `JIVE_BUILD_TARGET=base` or unset. Reaches no deployment itself. |
| `deploy-plan` | Selects environments from the pipeline context without calling Convex. The GitHub environment links to the first declared `convexSite` domain or the client package on npm. Each task lists the secrets its deploy needs. The legacy single-environment hook still resolves the live URL when `JIVE_DEPLOY_ENVIRONMENT` is set. |
| `upload-artifacts` | Nothing. |
| `deploy` | In order: checks whether this environment's client version is already on the registry; ensures the project and deployment; for `Preview`, [sets its usage limits and expiry](#what-a-preview-can-use); applies environment variables; mints a deploy key and runs `convex deploy`, then `afterDeploy`; deletes the key; adds missing custom domains and sets canonical URLs; publishes the client, unless its version was already on the registry; for `Preview`, [tags the client with the branch](#the-published-client). |

`get-config` remains available as a transitional fallback for unmigrated packages that still keep `jive.cicd` and `jive:cicd:get-config`.

### What the audit needs

The audit is
[jive-abstract-library's](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings), run on the
backend: the type check, the test files a change can affect, the lint that bans `null` and `undefined`, and the format check.
Every check runs whatever the others find, and the audit ends by listing each that failed. A backend needs:

- the `tsconfig.json` [above](#extending-it). It extends the library's strict settings, adds the web's types, which Convex's
  runtime has, and covers every TypeScript file of the backend: its functions, tests and scripts. It leaves names nothing
  uses to the lint, since Convex writes some into the files it generates for a component. In a Bun workspace it also
  sets `"compilerOptions": { "preserveSymlinks": false }`, and the audit fails saying so without it.
  `convex/tsconfig.json` stays as Convex wrote it: `build` type-checks the functions with it, as `convex deploy` does.
- its code formatted with the library's settings. The audit names each file that isn't, and prints the command that formats
  them. It leaves out `convex/_generated`, which Convex writes.
- a value that may be absent as Effect's [`Option`](https://effect.website/docs/data-types/option/), made where it arrives:
  `Option.fromNullOr(await ctx.db.get(id))`, `Option.fromUndefinedOr(args.name)`.
- indexed, bounded Convex database queries. Registered as an `AuditLintExtension` on `jive-abstract-library`'s
  `defineAuditCommand`, `jive-backend-convex cicd audit` runs two type-aware Convex query-scan rules on affected
  TypeScript files during incremental audits and across all non-generated TypeScript files during full audits (`--all`,
  `JIVE_AUDIT_FULL=1`, or when no comparison baseline exists; skipping `_generated/`, `dist/`, and `node_modules/`):
  - `no-convex-full-table-scan`: rejects `db.query(...)` / `db.system.query(...)` / `db.table(...).query(...)` without
    `.withIndex(...)` or `.withSearchIndex(...)`, rejects `.fullTableScan()`, rejects implicit widening of a
    `QueryInitializer` to `Query`/`OrderedQuery`/`AsyncIterable`, and rejects `.filter(...)` over an unbounded system
    index (`by_creation_time` or `by_id`).
  - `no-convex-unbounded-read`: rejects `.collect()` and `for await (... of query)` over Convex database queries; use
    `.take(n)`, `.paginate(...)`, `.first()`, or `.unique()`.

  Both rules inspect Convex's own TypeScript declarations (`QueryInitializer`, `Query`, `OrderedQuery`), so non-Convex
  `.collect()` methods (for example on Effect streams) and non-Convex `for await` loops are never flagged. Other Convex
  abstracts and component packages (such as `jive-abstract-organization`, `jive-abstract-connector`, and
  `@jive-sh/workflow-platform`) can either invoke `jive-backend-convex lint-scans` directly in `jive:cicd:audit` or
  import `auditConvexScans`, `findConvexScanProblems`, and `formatConvexScanFindings` from
  `jive-abstract-backend-convex` to enforce the same rules without duplicating them. When Jive's reusable pipeline sets
  `JIVE_CI_STEP_TIMINGS_FILE`, `auditConvexScans` records the `audit:lint-scans` sub-step duration through
  `jive-abstract-library`'s fail-open `withCiStepTiming` helper.

A check of the backend's own runs after it, as in `"jive:cicd:audit": "jive-backend-convex cicd audit && bun run check-links"`.
Before 0.8.0 this hook did nothing, so a backend whose `audit` script doesn't run it isn't linted.

### Where Convex takes null or undefined

Convex 1.52.0 takes one of the two words in these places. Each has a form that says the same with an `Option` and that the
audit accepts; `test/convex-absence.test.ts` runs them all.

| Convex's API | Instead of | Write |
| --- | --- | --- |
| `paginate`, whose `cursor` is null for the first page | `.paginate({ numItems, cursor: null })` | `.paginate(encodePage({ numItems, cursor: maybeCursor }))` with `encodePage = Schema.encodeSync(Schema.Struct({ numItems: Schema.Number, cursor: Schema.OptionFromNullOr(Schema.String) }))`. Options that come from a client's `paginationOptsValidator` are passed on as they are |
| `withIndex`, whose `eq` finds the rows without a field by undefined, and `gt` those with it | `q.eq("device", undefined)` | `q.eq(...encodeDevice(["device", maybeDevice]))` with `encodeDevice = Schema.encodeSync(Schema.Tuple([Schema.Literal("device"), Schema.OptionFromUndefinedOr(DeviceId)]))`, where `DeviceId` is the schema of the field's own values |
| `filter`, which finds the rows without a field by undefined | `q.eq(q.field("nickname"), undefined)` | an index range as above, or the rows filtered in code: `Option.isNone(Option.fromUndefinedOr(device.nickname))` |
| `patch`, which removes a field set to undefined | `db.patch(id, { nickname: undefined })` | `db.replace(id, Struct.omit(device, ["nickname"]))` |
| A function whose `returns` allows `v.null()` | `return null` | return nothing, which Convex sends as null |
| A field whose own validator is `v.union(…, v.null())` | `{ account, limit: null }` | `encodeLimit({ account, limit: maybeLimit })`, with `Schema.OptionFromNullOr` for the field, or `v.optional` and no field |

### Previews beside a production deploy key

A production deploy key can't create a preview deployment, so a backend whose production deploys with one names another
credential for `Preview` alone:

```jsonc
"credential": "CONVEX_DEPLOY_KEY",
"environments": {
  "latest": { "environmentVariables": {}, "customDomains": [] },
  "Preview": { "environmentVariables": {}, "customDomains": [], "credential": "CONVEX_TEAM_ACCESS_TOKEN" }
}
```

`deploy-plan` lists each environment's own credential in its task's `requiredSecrets`, so the pipeline gives the `latest`
job the deploy key and the `Preview` job the team access token, never both. Production deploys as it did without previews.
Any environment can name its own credential, such as a `Staging` that the hooks create.

**What a preview can reach.** The running preview has a database of its own and the variables its environment declares, plus
any [default variables](https://docs.convex.dev/production/environment-variables#project-environment-variable-defaults) the
Convex project gives new preview deployments, which the deploy log names as not declared. The `Preview` deploy job is
different. It runs the pull request's code with a team access token, which reaches every deployment of the team, production
included. The hooks use it only on the pull request's own deployment, but nothing in Convex limits it to that. GitHub gives
a repository's secrets to any branch pushed to that repository, so whoever can push one can read the token as soon as the
repository stores it, with or without previews. GitHub gives no secret to a pull request from a fork ([secrets in forks](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflows-in-forked-repositories)),
whose `Preview` job therefore fails for the missing secret.

### What a preview can use

A preview draws on the same Convex allowance of the team as production, so one that runs away or is forgotten could stop
production. Each `Preview` deploy therefore does two things to that pull request's deployment, before it pushes any code:

- **It sets three monthly [usage limits](https://docs.convex.dev/production/usage-limits).** Convex turns a deployment that
  exceeds one off until the next calendar month (UTC), and its functions answer with an error that says so.
- **It has Convex delete the deployment 3 days from then**, so every deploy starts the 3 days again.

| Limit | Default | Why |
| --- | --- | --- |
| `functionCalls` | 50,000 | About 100 MB of database use at 2 KB a call, which is what [the Professional plan](https://docs.convex.dev/production/state/limits) includes per call (50 GB for 25 million). |
| `databaseIoGb` | 1 | The least Convex takes. |
| `dataEgressGb` | 1 | The least Convex takes. |

A package changes them in its `Preview` environment, naming all three:

```jsonc
"Preview": {
  "environmentVariables": {},
  "customDomains": [],
  "usageLimits": { "functionCalls": 200000, "databaseIoGb": 1, "dataEgressGb": 1 }
}
```

- **1 GB is a whole month of the Free and Starter plans' database use**, and Convex takes [whole numbers from
  1](https://docs.convex.dev/deployment-api/create-usage-limit) only. So the limit on function calls is what keeps a preview small. A
  preview whose calls use more than 20 KB each on average reaches 1 GB before it reaches 50,000 calls. The limits are also each
  preview's own: several previews together can use several times as much.
- **A limit changed by hand is set back** by the next deploy. Limits by the day, warnings and limits on other metrics are left alone.
- **When a limit can't be set, the deploy fails before it pushes.** An earlier deploy's code may still be running, so the hook also
  moves the deployment's expiry to 35 minutes from then (Convex takes no less than 30). A deploy that sets the limits before that
  gives it 3 days again. If the expiry can't be moved either, the error asks you to delete the deployment in the Convex dashboard.
- **When the expiry can't be set, the deploy fails** before it pushes, too. The deployment then keeps the expiry it had: Convex gives a
  new preview [5 or 14 days, by plan](https://docs.convex.dev/production/multiple-deployments#preview).
- **No other deployment gets a limit or an expiry.** Convex would delete production too if production had an expiry. So the hook first
  asks Convex what the deployment is, and goes on only if its type is `preview` and its reference is this pull request's.

Closing a pull request does not delete its preview yet: the shared pipeline has no step for it, so the expiry does.

### Deploying with a production deploy key

For an environment whose credential is `"CONVEX_DEPLOY_KEY"` (or `CONVEX_DEPLOY_KEY` in legacy `jive.cicd.requiredSecrets`), each step of its deploy uses the key, or cannot run:

| Step | With a deploy key | Source |
| --- | --- | --- |
| Find the deployment | Asked of Convex with the key alone, as the `convex` CLI does (`deployment/url_for_key`, `deployment/team_and_project_for_key`; undocumented, read from convex 1.48.0's `deploymentSelection.ts`). The deploy stops unless its team id, project slug and reference are the manifest's team, project and the environment's name in lowercase. | CLI source |
| Create the project or a deployment | Cannot: Management API. The deployment must exist, with that reference. | [Management API authorization](https://docs.convex.dev/management-api#authorization) |
| Preview deployments | Cannot: one is created per pull request. `Preview` must [name a team access token as its own credential](#previews-beside-a-production-deploy-key); under legacy `jive.cicd`, `previews` must be false. | same |
| Environment variables, canonical URLs | Through the deployment's own API with `Convex <key>`. | [Deployment API authorization](https://docs.convex.dev/deployment-platform-api#authorization) |
| Push and `afterDeploy` | `convex deploy` and `convex run` with the key itself; no key is minted or deleted. | [Production deploy keys](https://docs.convex.dev/cli/deploy-key-types#production-deploy-keys) |
| Custom domains | Cannot list or add them: Management API. `customDomains` must be empty; canonical URLs are left as they are. | [Management API authorization](https://docs.convex.dev/management-api#authorization) |

**The deployment and the key, set up once.** The deployment's reference must be the environment's name in
lowercase (`latest` for `latest`). A project's default production deployment has reference `production`
([deployment types](https://docs.convex.dev/production/multiple-deployments#deployment-types)), so either create
the deployment with that reference, `npx convex deployment create latest --type=prod`
([from a script](https://docs.convex.dev/production/multiple-deployments#from-a-script)), or change an existing
one's reference with the Management API's update-deployment call (`PATCH /v1/deployments/<name>` with
`{ "reference": "latest" }`; spec at https://api.convex.dev/v1/openapi.json, gated by `deployment:updateReference`,
[role actions](https://docs.convex.dev/team-management/role-actions#lifecycle-and-configuration)). The key must be
allowed every action the hooks take ([role actions](https://docs.convex.dev/team-management/role-actions#data-plane-and-runtime)):

| Action | Needed for |
| --- | --- |
| `deployment:deploy` | `convex deploy` |
| `deployment:env:view` | Reading the variables first; without it no `generateOnce` key can be proven absent, so the deploy stops |
| `deployment:env:write` | Setting the declared variables |
| `deployment:functions:runInternalQueries`, `runInternalMutations`, `runInternalActions` | `afterDeploy`, when it names an internal function |

Convex's docs name no action for reading the canonical URLs, which legacy single-environment planning and client publication need;
this repo's end-to-end test mints a key with exactly the actions above and runs every hook with it, so a key with
them is known to be enough.

A key that is not a production key (`dev:`, `preview:`) is refused. If the variable the manifest does not name for the
environment is set as well, every hook refuses rather than guess which credential acts; Jive's pipeline only exports the secrets
`requiredSecrets` lists, so this guards local runs and misconfigured environments. A Management API call made under
a deploy key fails naming its step, never silently.

Environment variables are applied before the push, so the pushed code, including an `auth.config.ts` that
reads deployment variables (as in Convex's [Clerk guide](https://docs.convex.dev/auth/clerk#configuring-the-backend)),
sees them from its first request.

### Generate-once keys

A key like `CONNECTION_KEY` seals data; replacing it makes that data unreadable. So the deploy generates one
only after reading the deployment's variables successfully and finding it absent. If the list cannot be read,
the deploy stops. A key pair whose two variables are half present stops the deploy rather than generating the
other half. The deployment holds the only copy of a generated key.

### Custom domains

On non-Preview environments, the deploy adds each declared domain the deployment lacks, then reconciles its DNS records
through the organization's `domain-host` connector (`jive org <owner> on domain-host.zone` and `domain-host.record-set`):

- Discovers the owning zone by suffix-walking `domain-host.zone get` (most-specific first), so the deploy job only needs
  `read` on the owning `<zone>`.
- Idempotently creates or updates the `CNAME` record set (`<zone>/<relativeName>/cname` -> `convex.domains`) and the
  ownership-verification `TXT` record set (`<zone>/<txtRelativeName>/txt` -> `<deployment-name>`, for
  `_convex_domains.<domain>`, per [abuse protection](https://docs.convex.dev/production/abuse-protection#setup)),
  requiring `read` and `write` strictly on those two record-set scopes.
- Conflicts, missing permissions, or DNS provider refusals fail the deploy non-zero, naming the exact
  `<zone>/<relativeName>/<type>` record-set scope.

A domain marked `canonical` becomes the deployment's canonical URL only once Convex reports it verified: Convex accepts
an unverified domain as canonical, and the published client would then point at a host that does not answer. A domain
removed from the manifest is reported, not deleted.

### The published client

Published under `clientPackageName`, with the version and dist-tag `jive-abstract-library` uses: environment
`latest` publishes the bare version under `latest`; any other environment `<version>-<environment>` under
`<environment>`; Preview `<version>-preview-<sha>` under `preview-<sha>`. Name the production environment
`latest` so `npm install @example/server-client` resolves to it. A deploy whose version is already on the registry, such as
a push without a version bump, still deploys the functions but leaves the published client alone, so bump `version`
whenever callers need a new client (a changed `api`, or new URLs).

**A Preview's client also gets a tag for its git branch**, which the last step of each Preview deploy moves to that commit's
client. Another package on a branch of the same name, such as the app that calls this backend, finds its server's preview with
it: `npm view "@example/server-client@$TAG" version`.

- **The tag** is [jive-abstract-library](https://github.com/jive-sh/jive-abstract-library)'s `previewBranchTag(branch)`, such as
  `preview-branch-feature-new-login-` and a hash for `feature/New Login`. npm takes it for any branch name. It is never `latest`,
  a commit's `preview-<sha>` or an environment's tag: an environment can't have a name that starts with `preview-branch-`.
- **Two branches with the same tag** would share it: the last one deployed holds it, and a package on the other branch finds
  the wrong preview. That takes two names that read alike and whose hashes start with the same 8 digits, a chance of 1 in 4
  billion for such a pair. Renaming either branch gives it another tag.
- **A pull request and a manual run of one branch** deploy to two deployments and share the branch's tag, so the last one run
  holds it.
- **The tag is set with `NPM_TOKEN`**, and a job without it warns and sets no tag. npm also lets a trusted publisher
  [manage tags](https://docs.npmjs.com/trusted-publishers#managing-dist-tags-with-trusted-publishing) when its **Allow npm
  dist-tag** option is on, which this deploy doesn't use yet. A registry named in `publishConfig.registry` is asked without npm's
  token.
- **Nothing removes the tag** when the branch is gone. It then names a client whose deployment Convex has deleted.

**The client is published even when the backend's `package.json` says `"private": true`.** That field is about the backend's own
package, which nothing publishes. The client is another package, and `clientPackageName` names it for publishing. Its manifest
doesn't get the field.

```ts
import { ConvexClient } from "convex/browser";
import { api, convexUrl } from "@example/server-client";

const client = new ConvexClient(convexUrl);
const latest = await client.query(api.deploys.latest, {});
```

Publishing goes through `jive-abstract-library`'s `publishPackage`, the same npm path a library's release
takes: it authenticates with `NPM_TOKEN` when that secret is set, and otherwise relies on npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers), which needs a trusted publisher on the package
naming the caller workflow `pipeline.yml` and the environment being deployed, with publishing allowed. npm
configures trusted publishers in a package's own settings page, so the first publish of a new client uses
`NPM_TOKEN` (listed in `requiredSecrets`); remove it once the trusted publisher is in place.

The package exports `api`, the types `DataModel`, `Doc`, `Id` and `TableNames`, `convexUrl` (the canonical
client API URL), `convexSiteUrl`, and `deployment` (`environment`, `sourceCommitSha`, `version`), then the backend's own
exports. It declares `convex` as a peer dependency with the backend's own range.

#### The backend's own exports

The generated `api` gives callers types, not values, so a list that a function validates against and a caller shows, such
as the choices of a setting, would be written twice. `clientExports` names one TypeScript module both read:

```ts
// client-exports.ts
/** The themes an account can choose. */
export const THEMES = ["light", "dark"] as const;

// convex/accounts.ts
import { THEMES } from "../client-exports";
const theme = v.union(...THEMES.map((choice) => v.literal(choice)));

// a caller
import { THEMES, api } from "@example/server-client";
```

The client holds the module's source, for its types and comments, and the JavaScript compiled from it, so the whole file is
public on npm. `build`, and `deploy` before it changes anything, refuses a module that callers would get broken
or in part:

- one that imports anything, a type included, since the client ships it without the files and packages around it;
- one with a default export, or an export named like one of the client's own above: `export *` leaves both out silently;
- one that exports nothing.

## Limitations and open questions

- **Old clients against new functions.** A deploy replaces the functions an already-installed client calls.
  Nothing yet stops a change that breaks those callers.
- **A preview can still use up a small plan's database allowance**, since 1 GB a month is [the least Convex can limit it
  to](#what-a-preview-can-use).
- **Self-hosted Convex** (`CONVEX_SELF_HOSTED_URL`) is not an environment kind yet. The deployment and
  credential handling are behind one module each, so a self-hosted target can be added as another kind.
- **Either credential is long-lived.** Only the deploy job receives the Convex credential, `NPM_TOKEN` and
  any declared `fromSecret` variables. A deploy key reaches one deployment and a team token reaches the team.
- **A deploy key's deployment is found through Convex's CLI endpoints**, which Convex does not document; a change
  there breaks deploy-key runs, with the reply quoted in the error.
- With a deploy key, canonical URLs are only read, never set: the manifest allows no custom domains, and listing
  the deployment's is a Management API call.
- The generated `api.d.ts` also declares internal function names (types only; clients cannot call them).

## Developing this abstract

`bun run jive:cicd:build` builds and installs the CLI locally; `bun run jive:cicd:audit` type-checks this package, runs its
tests, lints it and checks its formatting, as [jive-abstract-library](https://github.com/jive-sh/jive-abstract-library) does
for every package. The tests reach Convex and npm only through fakes:

- `test/hooks.test.ts` runs each hook as the pipeline does and pins every request and command it makes, in order, and where
  it stops when a step fails.
- `test/audit.test.ts` runs the audit hook in a copy of `test/fixture`, a backend that passes it, and then with one mistake
  at a time, each of which fails it.
- `test/convex-absence.test.ts` runs the forms in [Where Convex takes null or undefined](#where-convex-takes-null-or-undefined)
  against an in-memory Convex.

`tsconfig.json` is this package's own. `tsconfig.package.json` is the one it publishes for backends to extend, since theirs
covers other folders and adds the web's types.

CI runs nothing else, because this repo is a library and its pipeline holds no Convex credential. `bun run test:e2e`, run by hand only, runs every hook but `audit` of the
built CLI against `test/fixture` on a throwaway Convex project in the fixture's real team (deleted afterwards) and publishes the fixture's client to a registry the test serves
itself. It needs `CONVEX_TEAM_ACCESS_TOKEN` for the fixture's team. After the team-token hooks it covers the deploy-key
path live: it creates a production deployment with reference `latest` in the throwaway project, mints a production
deploy key for it with only the actions listed above, and runs `deploy-plan` and `deploy` with only
`CONVEX_DEPLOY_KEY` set.

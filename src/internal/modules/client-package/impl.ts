import { Effect, FileSystem, Option, Record, Schema, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { resolve } from "node:path";
import {
  currentEnvironment,
  ensureNpm,
  planNpmRelease,
  previewBranchTag,
  publishPackage,
  releaseDistTag,
  releaseVersion,
  type DeployPlan,
  type PipelineContext,
} from "jive-abstract-library";
import { CLIENT_PACKAGE_DIR, CONVEX_CONFIG_FILE, CONVEX_GENERATED_DIR, NPM_REGISTRY_URL, NPM_TOKEN_SECRET } from "../../common/constants";
import { jobVariables } from "../../common/job-variables";
import { BACKEND_CONVEX_KEY, type PackageJson } from "../../public/manifest";
import type { CanonicalUrls } from "../convex-deployment-api/interface";
import { backendModules } from "../index";
import { exportedNames, prepareClientExports, type ClientExports } from "./client-exports";
import type { IClientPackage } from "./interface";

/** Generated files the client ships. `server.*` is left out: it is for writing functions, not calling them. */
const GENERATED_FILES = ["api.js", "api.d.ts", "dataModel.d.ts"] as const;

const PROVIDER_HOSTS = { Github: "github.com", Gitlab: "gitlab.com" } as const satisfies Record<PipelineContext["provider"], string>;

const ConvexJson = Schema.Struct({
  codegen: Schema.OptionFromOptionalKey(
    Schema.Struct({
      staticApi: Schema.OptionFromOptionalKey(Schema.Boolean),
      staticDataModel: Schema.OptionFromOptionalKey(Schema.Boolean),
    }),
  ),
});

/** The backend's own range of `convex`, which its client declares as a peer dependency. */
function convexRangeOf(packageJson: PackageJson): Effect.Effect<string, string> {
  return Option.match(
    Option.flatMap(packageJson.dependencies, (dependencies) => Record.get(dependencies, "convex")),
    {
      onNone: () => Effect.fail(`"convex" must be in dependencies: the published client declares it as a peer dependency with the same range`),
      onSome: Effect.succeed,
    },
  );
}

/** The registry the client publishes to, when the manifest names one rather than using npm's configured registry. */
function registryOf(packageJson: PackageJson): Option.Option<string> {
  return pipe(
    Option.flatMap(packageJson.publishConfig, (config) => Option.fromNullishOr(config["registry"])),
    Option.map((registry) => String(registry)),
  );
}

/** The lines the client's index.js and index.d.ts end with to pass on the backend's own exports; none when it declares none. */
const reexports = (maybeClientExports: Option.Option<ClientExports>): ReadonlyArray<string> =>
  Option.toArray(Option.as(maybeClientExports, `export * from "./client-exports.js";`));

function indexJs(
  urls: CanonicalUrls,
  deployment: { environment: string; sourceCommitSha: string; version: string },
  maybeClientExports: Option.Option<ClientExports>,
): string {
  return [
    `export { api } from "./_generated/api.js";`,
    `/** The URL to pass to ConvexClient or ConvexReactClient: this environment's canonical Convex API URL. */`,
    `export const convexUrl = ${JSON.stringify(urls.convexCloud)};`,
    `/** Where this environment's HTTP actions are served. */`,
    `export const convexSiteUrl = ${JSON.stringify(urls.convexSite)};`,
    `/** Which deploy these functions came from. */`,
    `export const deployment = ${JSON.stringify(deployment)};`,
    ...reexports(maybeClientExports),
    ``,
  ].join("\n");
}

const INDEX_D_TS_LINES = [
  `export { api } from "./_generated/api.js";`,
  `export type { DataModel, Doc, Id, TableNames } from "./_generated/dataModel.js";`,
  `export declare const convexUrl: string;`,
  `export declare const convexSiteUrl: string;`,
  `export declare const deployment: { readonly environment: string; readonly sourceCommitSha: string; readonly version: string };`,
];

const indexDTs = (maybeClientExports: Option.Option<ClientExports>): string => [...INDEX_D_TS_LINES, ...reexports(maybeClientExports), ``].join("\n");

export class ClientPackageImpl extends implementing(backendModules.ClientPackage).uses(FileSystem.FileSystem, HttpClient.HttpClient) implements IClientPackage {
  *checkPublishable(packageJson: PackageJson): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const text = yield* pipe(
      fs.readFileString(CONVEX_CONFIG_FILE),
      Effect.mapError((e) =>
        e.reason._tag === "NotFound" ? `${CONVEX_CONFIG_FILE} is missing. ${this.staticCodegenAdvice()}` : `Cannot read ${CONVEX_CONFIG_FILE}: ${e.message}`,
      ),
    );
    const config = yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(ConvexJson))(text),
      Effect.mapError((e) => `${CONVEX_CONFIG_FILE} cannot be read: ${e.message}`),
    );
    const isStatic = Option.exists(
      config.codegen,
      ({ staticApi, staticDataModel }) => Option.contains(staticApi, true) && Option.contains(staticDataModel, true),
    );
    if (!isStatic) return yield* Effect.fail(this.staticCodegenAdvice());
    yield* convexRangeOf(packageJson);
    yield* this.loadClientExports(packageJson);
  }

  *plan(input: { readonly packageJson: PackageJson; readonly environment: string; readonly context: PipelineContext }): EffectGen<DeployPlan, string> {
    const { packageJson, environment, context } = input;
    return yield* planNpmRelease({
      name: packageJson.jive[BACKEND_CONVEX_KEY].clientPackageName,
      version: releaseVersion(packageJson.version, environment, context.sourceCommitSha),
      registry: registryOf(packageJson),
      // The manifest names the client to publish it. A private package.json is about the backend, which nothing publishes.
      isPrivate: false,
    });
  }

  *publish(input: {
    readonly packageJson: PackageJson;
    readonly environment: string;
    readonly context: PipelineContext;
    readonly urls: CanonicalUrls;
  }): EffectGen<void, string> {
    const { packageJson, environment, context, urls } = input;
    const fs = this.getDependency(FileSystem.FileSystem);
    const packageDir = resolve(CLIENT_PACKAGE_DIR);
    const generatedDir = resolve(packageDir, "_generated");
    const version = releaseVersion(packageJson.version, environment, context.sourceCommitSha);
    const distTag = releaseDistTag(environment, context.sourceCommitSha);
    const convexRange = yield* convexRangeOf(packageJson);
    const maybeClientExports = yield* this.loadClientExports(packageJson);

    const write = (path: string, text: string) => Effect.mapError(fs.writeFileString(path, text), (e) => `Cannot write ${path}: ${e.message}`);
    yield* Effect.mapError(fs.remove(packageDir, { recursive: true, force: true }), (e) => `Cannot clear ${packageDir}: ${e.message}`);
    yield* Effect.mapError(fs.makeDirectory(generatedDir, { recursive: true }), (e) => `Cannot create ${generatedDir}: ${e.message}`);
    for (const file of GENERATED_FILES) {
      yield* Effect.mapError(
        fs.copyFile(resolve(CONVEX_GENERATED_DIR, file), resolve(generatedDir, file)),
        (e) => `Cannot copy ${CONVEX_GENERATED_DIR}/${file} into the client: ${e.message}`,
      );
    }
    if (Option.isSome(maybeClientExports)) {
      yield* write(resolve(packageDir, "client-exports.js"), maybeClientExports.value.js);
      yield* write(resolve(packageDir, "client-exports.ts"), maybeClientExports.value.source);
    }
    yield* write(resolve(packageDir, "index.js"), indexJs(urls, { environment, sourceCommitSha: context.sourceCommitSha, version }, maybeClientExports));
    yield* write(resolve(packageDir, "index.d.ts"), indexDTs(maybeClientExports));
    yield* write(
      resolve(packageDir, "package.json"),
      `${JSON.stringify({
        name: packageJson.jive[BACKEND_CONVEX_KEY].clientPackageName,
        version,
        license: packageJson.license,
        ...Option.match(packageJson.description, { onNone: () => ({}), onSome: (description) => ({ description }) }),
        type: "module",
        // npm's provenance check for trusted publishing compares this with the repository that ran the workflow.
        repository: { type: "git", url: `git+https://${PROVIDER_HOSTS[context.provider]}/${context.repository.owner}/${context.repository.name}.git` },
        exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
        peerDependencies: { convex: convexRange },
        ...Option.match(packageJson.publishConfig, { onNone: () => ({}), onSome: (publishConfig) => ({ publishConfig }) }),
      })}\n`,
    );

    yield* Effect.log(
      `Publishing the client ${packageJson.jive[BACKEND_CONVEX_KEY].clientPackageName}@${version} under "${distTag}" (Convex URL ${urls.convexCloud})`,
    );
    yield* ensureNpm();
    yield* publishPackage({
      packageDir,
      outDir: resolve("dist"),
      version,
      distTag,
    });
  }

  *tagPreviewBranch(input: { readonly packageJson: PackageJson; readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string> {
    const { packageJson, environment, context } = input;
    const name = packageJson.jive[BACKEND_CONVEX_KEY].clientPackageName;
    const version = releaseVersion(packageJson.version, environment, context.sourceCommitSha);
    const tag = previewBranchTag(context.sourceBranch);
    const registry = Option.getOrElse(registryOf(packageJson), () => NPM_REGISTRY_URL).replace(/\/+$/, "");
    const maybeToken = Record.get(jobVariables(currentEnvironment()), NPM_TOKEN_SECRET);
    // The token is npm's, so no other registry is sent it, as when the client is published.
    const isNpm = registry === NPM_REGISTRY_URL;
    if (isNpm && Option.isNone(maybeToken)) {
      yield* Effect.logWarning(`Not tagging ${name}@${version} as "${tag}": that takes ${NPM_TOKEN_SECRET}, which this job does not have`);
      return;
    }

    const purpose = `tag ${name}@${version} as "${tag}"`;
    const request = HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.put(`${registry}/-/package/${name.replace("/", "%2f")}/dist-tags/${tag}`), version);
    const response = yield* pipe(
      isNpm && Option.isSome(maybeToken) ? HttpClientRequest.bearerToken(request, maybeToken.value) : request,
      this.getDependency(HttpClient.HttpClient).execute,
      Effect.mapError((e) => `Could not ${purpose}: ${e.message}`),
    );
    if (response.status < 200 || response.status >= 300) {
      const text = yield* pipe(
        response.text,
        Effect.mapError((e) => `Could not ${purpose}: reading the registry's reply failed: ${e.message}`),
      );
      return yield* Effect.fail(`Could not ${purpose}: the registry answered ${response.status}: ${text.trim().slice(0, 300)}`);
    }
    yield* Effect.log(`Tagged ${name}@${version} as "${tag}", the preview of branch "${context.sourceBranch}"`);
  }

  /** The module `clientExports` names, checked and ready to publish; none when the manifest names none. */
  private *loadClientExports(packageJson: PackageJson): EffectGen<Option.Option<ClientExports>, string> {
    const maybePath = Option.map(packageJson.jive[BACKEND_CONVEX_KEY].clientExports, ({ file }) => file);
    if (Option.isNone(maybePath)) return Option.none();
    const path = maybePath.value;
    const source = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFileString(path),
      Effect.mapError((e) =>
        e.reason._tag === "NotFound"
          ? `${path} is missing, which jive.${BACKEND_CONVEX_KEY}.clientExports says the client exports`
          : `Cannot read ${path}: ${e.message}`,
      ),
    );
    return Option.some(yield* prepareClientExports({ path, source, namesTaken: exportedNames(INDEX_D_TS_LINES.join("\n")) }));
  }

  private staticCodegenAdvice(): string {
    return (
      `${CONVEX_CONFIG_FILE} must set {"codegen": {"staticApi": true, "staticDataModel": true}} so the published client's types ` +
      `stand alone, without the backend's source (https://docs.convex.dev/config/convex.json).`
    );
  }
}

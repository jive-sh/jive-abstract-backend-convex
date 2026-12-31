import { Effect, Option, Record, Redacted, Schema, SchemaIssue, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { currentEnvironment } from "jive-abstract-library";
import { CONVEX_CLI_API_URL, DEPLOY_ENVIRONMENT_VARIABLE } from "../../common/constants";
import { jobVariables, type JobVariables } from "../../common/job-variables";
import { BACKEND_CONVEX_KEY, DEPLOY_KEY_SECRET, TEAM_ACCESS_TOKEN_SECRET, credentialSecretOf, type ConvexCredentialSecret } from "../../public/manifest";
import { backendModules } from "../index";
import { ConvexCredential, type DeployKeyDeployment, type IConvexCredential } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

const KeyUrl = Schema.String;
const KeyOwner = Schema.Struct({
  teamId: Schema.Number,
  project: Schema.String,
  reference: Schema.OptionFromOptionalNullOr(Schema.String),
});

/**
 * A production deploy key is `prod:<deployment-name>|<secret>`; dev keys start `dev:` and preview keys
 * `preview:<team>:<project>|` (https://docs.convex.dev/cli/deploy-key-types). Never echoes the key.
 */
export function productionDeployKeyName(key: string): Option.Option<string> {
  return pipe(
    Option.fromNullOr(key.match(/^prod:([a-z0-9-]+)\|.+$/)),
    Option.flatMap((match) => Option.fromUndefinedOr(match[1])),
  );
}

/**
 * The credential `secret` names, from the job's `variables`. The other credential's variable being set too is refused,
 * not ignored: a shell holding both would otherwise act with whichever the manifest happens to list.
 */
export function credentialFrom(secret: ConvexCredentialSecret, variables: JobVariables): Effect.Effect<ConvexCredential, string> {
  return Effect.suspend((): Effect.Effect<ConvexCredential, string> => {
    const other = secret === TEAM_ACCESS_TOKEN_SECRET ? DEPLOY_KEY_SECRET : TEAM_ACCESS_TOKEN_SECRET;
    const maybeValue = Record.get(variables, secret);
    if (Option.isNone(maybeValue)) {
      return Effect.fail(
        secret === TEAM_ACCESS_TOKEN_SECRET
          ? `${TEAM_ACCESS_TOKEN_SECRET} is not set. It is a Convex team access token (Convex dashboard, team settings), stored as a repository secret and listed in jive.cicd.requiredSecrets.`
          : `${DEPLOY_KEY_SECRET} is not set. It is a production deploy key (Convex dashboard, the deployment's settings), stored as a repository secret and listed in jive.cicd.requiredSecrets.`,
      );
    }
    if (Record.has(variables, other)) {
      return Effect.fail(
        `Both ${TEAM_ACCESS_TOKEN_SECRET} and ${DEPLOY_KEY_SECRET} are set. This package deploys with ${secret}, its jive.cicd.requiredSecrets says; unset ${other} so which credential acts is not a guess.`,
      );
    }
    const { value } = maybeValue;
    if (secret === TEAM_ACCESS_TOKEN_SECRET) return Effect.succeed(ConvexCredential.TeamAccessToken({ token: Redacted.make(value) }));
    return Option.match(productionDeployKeyName(value), {
      onNone: () =>
        Effect.fail(
          `${DEPLOY_KEY_SECRET} is not a production deploy key (one starts "prod:<deployment-name>|"); dev and preview keys cannot deploy an environment.`,
        ),
      onSome: (deploymentName) => Effect.succeed(ConvexCredential.DeployKey({ key: Redacted.make(value), deploymentName })),
    });
  });
}

export class ConvexCredentialImpl
  extends implementing(backendModules.ConvexCredential).uses(backendModules.Package, HttpClient.HttpClient)
  implements IConvexCredential
{
  *current(): EffectGen<ConvexCredential, string> {
    const packageJson = yield* this.dependencies.Package.load();
    const variables = jobVariables(currentEnvironment());
    const maybeEnvironment = Record.get(variables, DEPLOY_ENVIRONMENT_VARIABLE);
    if (Option.isNone(maybeEnvironment)) {
      return yield* Effect.fail(`${DEPLOY_ENVIRONMENT_VARIABLE} is not set, so which environment's Convex credential to use is unknown`);
    }
    const maybeSecret = credentialSecretOf(packageJson, maybeEnvironment.value);
    if (Option.isNone(maybeSecret)) {
      return yield* Effect.fail(
        Option.isSome(packageJson.jive.cicd)
          ? `jive.cicd.requiredSecrets must list exactly one of ${TEAM_ACCESS_TOKEN_SECRET} and ${DEPLOY_KEY_SECRET}`
          : `jive.${BACKEND_CONVEX_KEY}.credential must be set to ${TEAM_ACCESS_TOKEN_SECRET} or ${DEPLOY_KEY_SECRET}`,
      );
    }
    return yield* credentialFrom(maybeSecret.value, variables);
  }

  *deployKeyDeployment(credential: { readonly key: Redacted.Redacted<string>; readonly deploymentName: string }): EffectGen<DeployKeyDeployment, string> {
    const url = yield* this.askAboutKey("deployment/url_for_key", credential.key, KeyUrl);
    const owner = yield* this.askAboutKey("deployment/team_and_project_for_key", credential.key, KeyOwner);
    return {
      deployment: { name: credential.deploymentName, cloudUrl: url },
      teamId: owner.teamId,
      projectSlug: owner.project,
      maybeReference: owner.reference,
    };
  }

  /** One question about the key, as the `convex` CLI asks it: the key in the body, no other credential. */
  private *askAboutKey<A>(path: string, key: Redacted.Redacted<string>, schema: Schema.Codec<A, unknown, never, never>): EffectGen<A, string> {
    const purpose = `ask Convex which deployment ${DEPLOY_KEY_SECRET} names (${path})`;
    const response = yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(`${CONVEX_CLI_API_URL}/${path}`), { deployKey: Redacted.value(key) }),
      ),
      Effect.mapError((e) => `Could not ${purpose}: ${e.message}`),
    );
    const text = yield* pipe(
      response.text,
      Effect.mapError((e) => `Could not ${purpose}: reading the reply failed: ${e.message}`),
    );
    if (response.status !== 200) return yield* Effect.fail(`Could not ${purpose}: Convex answered ${response.status}: ${text.trim().slice(0, 300)}`);
    return yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text),
      Effect.mapError((e) => `Could not ${purpose}: Convex's reply has an unexpected shape:\n${formatSchemaError(e.issue)}`),
    );
  }
}

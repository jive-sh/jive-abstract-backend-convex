import { Array as Arr, Effect, Option, Schema } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import type { RequestDestination, UsageLimits } from "../../public/manifest";
import type { ConvexDeployment } from "../convex-management-api/interface";
import { backendModules } from "../index";
import type { CanonicalUrls, IConvexDeploymentApi } from "./interface";

const EnvironmentVariables = Schema.Struct({ environmentVariables: Schema.Record(Schema.String, Schema.String) });
const CanonicalUrlsReply = Schema.Struct({ convexCloudUrl: Schema.String, convexSiteUrl: Schema.String });
/** The names stay plain strings: a deployment may hold a limit on a metric Convex added since. */
const UsageLimitsReply = Schema.Struct({
  usageLimits: Schema.Array(
    Schema.Struct({ id: Schema.String, metric: Schema.String, window: Schema.String, limitType: Schema.String, limit: Schema.Number, enabled: Schema.Boolean }),
  ),
});

function apiUrl(deployment: ConvexDeployment, path: string): string {
  return `${deployment.cloudUrl}/api/v1/${path}`;
}

export class ConvexDeploymentApiImpl extends implementing(backendModules.ConvexDeploymentApi).uses(backendModules.ConvexHttp) implements IConvexDeploymentApi {
  *listEnvironmentVariables(deployment: ConvexDeployment): EffectGen<ReadonlyMap<string, string>, string> {
    const { environmentVariables } = yield* this.dependencies.ConvexHttp.send(
      {
        method: "GET",
        url: apiUrl(deployment, "list_environment_variables"),
        auth: "Convex",
        purpose: `list the environment variables of ${deployment.name}`,
      },
      EnvironmentVariables,
    );
    return new Map(Object.entries(environmentVariables));
  }

  *setEnvironmentVariables(deployment: ConvexDeployment, variables: ReadonlyMap<string, string>): EffectGen<void, string> {
    if (variables.size === 0) return;
    yield* this.dependencies.ConvexHttp.sendWithoutReply({
      method: "POST",
      url: apiUrl(deployment, "update_environment_variables"),
      auth: "Convex",
      maybeBody: Option.some({ changes: [...variables].map(([name, value]) => ({ name, value })) }),
      purpose: `set ${[...variables.keys()].join(", ")} on ${deployment.name}`,
    });
  }

  *ensureMonthlyUsageLimits(deployment: ConvexDeployment, limits: UsageLimits): EffectGen<void, string> {
    const { usageLimits: existing } = yield* this.dependencies.ConvexHttp.send(
      {
        method: "GET",
        url: apiUrl(deployment, "list_usage_limits"),
        auth: "Convex",
        purpose: `list the usage limits of ${deployment.name}`,
      },
      UsageLimitsReply,
    );
    for (const [metric, limit] of Object.entries(limits)) {
      const monthly = existing.filter((held) => held.metric === metric && held.window === "month" && held.limitType === "disable");
      if (monthly.some((held) => held.enabled && held.limit === limit)) {
        yield* Effect.log(`  ${metric}: ${limit} a month, unchanged`);
        continue;
      }
      const path = Option.match(Arr.head(monthly), { onNone: () => "create_usage_limit", onSome: ({ id }) => `update_usage_limit/${encodeURIComponent(id)}` });
      yield* this.dependencies.ConvexHttp.sendWithoutReply({
        method: "POST",
        url: apiUrl(deployment, path),
        auth: "Convex",
        maybeBody: Option.some({ metric, window: "month", limitType: "disable", limit, enabled: true }),
        purpose: `limit the ${metric} of ${deployment.name} to ${limit} a month`,
      });
      yield* Effect.log(`  ${metric}: ${limit} a month, set`);
    }
  }

  *getCanonicalUrls(deployment: ConvexDeployment): EffectGen<CanonicalUrls, string> {
    const urls = yield* this.dependencies.ConvexHttp.send(
      {
        method: "GET",
        url: apiUrl(deployment, "get_canonical_urls"),
        auth: "Convex",
        purpose: `read the canonical URLs of ${deployment.name}`,
      },
      CanonicalUrlsReply,
    );
    return { convexCloud: urls.convexCloudUrl, convexSite: urls.convexSiteUrl };
  }

  *setCanonicalUrl(input: {
    readonly deployment: ConvexDeployment;
    readonly destination: RequestDestination;
    readonly maybeUrl: Option.Option<string>;
  }): EffectGen<void, string> {
    yield* this.dependencies.ConvexHttp.sendWithoutReply({
      method: "POST",
      url: apiUrl(input.deployment, "update_canonical_url"),
      auth: "Convex",
      maybeBody: Option.some(
        Option.match(input.maybeUrl, {
          onNone: () => ({ requestDestination: input.destination }),
          onSome: (url) => ({ requestDestination: input.destination, url }),
        }),
      ),
      purpose: `set the ${input.destination} canonical URL of ${input.deployment.name}`,
    });
  }
}

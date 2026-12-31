import { Effect, Option, Redacted, Schema, SchemaIssue, flow, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { DEPLOY_KEY_SECRET, TEAM_ACCESS_TOKEN_SECRET } from "../../public/manifest";
import { ConvexCredential } from "../convex-credential/interface";
import { backendModules } from "../index";
import type { ConvexRequest, IConvexHttp } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

const JsonText = Schema.fromJsonString(Schema.Unknown);

/** What Convex answered, whatever the status. */
interface Reply {
  readonly status: number;
  readonly text: string;
}

/** The request to send, but for its credential. */
function httpRequestFor(request: ConvexRequest): HttpClientRequest.HttpClientRequest {
  if (request.method === "GET") return HttpClientRequest.get(request.url);
  const withoutBody = request.method === "PATCH" ? HttpClientRequest.patch(request.url) : HttpClientRequest.post(request.url);
  return Option.match(request.maybeBody, { onNone: () => withoutBody, onSome: (body) => HttpClientRequest.bodyJsonUnsafe(withoutBody, body) });
}

export class ConvexHttpImpl
  extends implementing(backendModules.ConvexHttp).uses(backendModules.ConvexCredential, HttpClient.HttpClient)
  implements IConvexHttp
{
  *send<A>(request: ConvexRequest, response: Schema.Codec<A, unknown, never, never>): EffectGen<A, string> {
    return yield* this.decode(request, yield* this.execute(request), response);
  }

  *sendWithoutReply(request: ConvexRequest): EffectGen<void, string> {
    yield* this.accepted(request, yield* this.execute(request));
  }

  *find<A>(request: ConvexRequest, response: Schema.Codec<A, unknown, never, never>): EffectGen<Option.Option<A>, string> {
    const reply = yield* this.execute(request);
    if (reply.status === 404) return Option.none();
    return Option.some(yield* this.decode(request, reply, response));
  }

  /**
   * The Authorization header for one request. The Management API takes only a team access token
   * (https://docs.convex.dev/management-api#authorization); a deployment's own API also takes a deploy key
   * (https://docs.convex.dev/deployment-platform-api#authorization). A Management API call under a deploy key
   * fails naming the step, never silently.
   */
  private *authorization(request: ConvexRequest): EffectGen<Redacted.Redacted<string>, string> {
    const credential = yield* this.dependencies.ConvexCredential.current();
    return yield* ConvexCredential.$match(credential, {
      TeamAccessToken: ({ token }) => Effect.succeed(Redacted.make(`${request.auth} ${Redacted.value(token)}`)),
      DeployKey: ({ key }) =>
        request.auth === "Convex"
          ? Effect.succeed(Redacted.make(`Convex ${Redacted.value(key)}`))
          : Effect.fail(
              `Could not ${request.purpose}: that is a Management API call, which takes only a team access token; this package deploys with ${DEPLOY_KEY_SECRET}, so the step needs ${TEAM_ACCESS_TOKEN_SECRET} instead`,
            ),
    });
  }

  private *execute(request: ConvexRequest): EffectGen<Reply, string> {
    const authorization = yield* this.authorization(request);
    const response = yield* pipe(
      httpRequestFor(request),
      HttpClientRequest.setHeader("Authorization", Redacted.value(authorization)),
      this.getDependency(HttpClient.HttpClient).execute,
      Effect.mapError((e) => `Could not ${request.purpose}: ${e.message}`),
    );
    const text = yield* pipe(
      response.text,
      Effect.mapError((e) => `Could not ${request.purpose}: reading the reply failed: ${e.message}`),
    );
    return { status: response.status, text };
  }

  /** The text of a reply whose status is a success. */
  private *accepted(request: ConvexRequest, reply: Reply): EffectGen<string, string> {
    if (reply.status < 200 || reply.status >= 300) {
      return yield* Effect.fail(`Could not ${request.purpose}: Convex answered ${reply.status}: ${reply.text.trim()}`);
    }
    return reply.text;
  }

  private *decode<A>(request: ConvexRequest, reply: Reply, schema: Schema.Codec<A, unknown, never, never>): EffectGen<A, string> {
    const text = yield* this.accepted(request, reply);
    return yield* pipe(
      Schema.decodeUnknownEffect(JsonText)(text),
      Effect.mapError(() => `Could not ${request.purpose}: Convex's reply is not JSON: ${text.slice(0, 200)}`),
      Effect.flatMap(
        flow(
          Schema.decodeUnknownEffect(schema),
          Effect.mapError((e) => `Could not ${request.purpose}: Convex's reply has an unexpected shape:\n${formatSchemaError(e.issue)}`),
        ),
      ),
    );
  }
}

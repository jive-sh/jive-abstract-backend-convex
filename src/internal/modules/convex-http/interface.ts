import type { Option, Schema } from "effect";
import type { EffectGen } from "effective-modules";

/** Which Convex API a request goes to, by its Authorization scheme: the Management API takes `Bearer <team token>`, a deployment's own API `Convex <team token or deploy key>`. */
export type ConvexAuthScheme = "Bearer" | "Convex";

/** A call to Convex. A POST's or PATCH's body is sent as JSON; one without is a call its URL says everything about. */
export type ConvexRequest = {
  readonly url: string;
  readonly auth: ConvexAuthScheme;
  /** What the call does, for error messages, e.g. `create deployment "production"`. */
  readonly purpose: string;
} & ({ readonly method: "GET" } | { readonly method: "POST" | "PATCH"; readonly maybeBody: Option.Option<object> });

export interface IConvexHttp {
  /**
   * Calls a Convex API with the package's credential and decodes the JSON reply. Any non-2xx status fails with
   * the status and Convex's reply, which carries its own `code` and `message`, so a refused call says why.
   */
  send<A>(request: ConvexRequest, response: Schema.Codec<A, unknown, never, never>): EffectGen<A, string>;
  /** Like `send`, for a call whose success has no body worth reading. */
  sendWithoutReply(request: ConvexRequest): EffectGen<void, string>;
  /** Like `send`, but a 404 is absence rather than failure. */
  find<A>(request: ConvexRequest, response: Schema.Codec<A, unknown, never, never>): EffectGen<Option.Option<A>, string>;
}

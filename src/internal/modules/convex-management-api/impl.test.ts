import { expect, test } from "bun:test";
import { Effect, Exit, Layer, Option, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { PREVIEW_LIFETIME_MINUTES, UNLIMITED_PREVIEW_LIFETIME_MINUTES } from "../../common/constants";
import { ConvexHttpImpl } from "../convex-http/impl";
import type { ConvexRequest } from "../convex-http/interface";
import { backendModules } from "../index";
import { ConvexManagementApiImpl } from "./impl";
import type { ConvexDeployment } from "./interface";

/**
 * Setting when Convex deletes a preview, against a Convex that answers `found` when asked about the deployment. Convex
 * deletes whatever has an expiry, so what matters is which deployments never get one. test/hooks.test.ts covers the calls in a deploy.
 */

const DEPLOYMENT: ConvexDeployment = { name: "calm-newt-1", cloudUrl: "https://calm-newt-1.convex.cloud" };
/** What Convex answers about one preview: no `previewIdentifier`, which its list of deployments does give. */
const PREVIEW = {
  name: "calm-newt-1",
  deploymentType: "preview",
  reference: "preview/pr-42",
  deploymentUrl: "https://calm-newt-1.convex.cloud",
  kind: "cloud",
};

async function expire(input: { readonly found: object; readonly minutes: number }) {
  const changes: Array<ConvexRequest> = [];
  const http = ConvexHttpImpl.mockLayer({
    *send<A>(_request: ConvexRequest, response: Schema.Codec<A, unknown, never, never>): EffectGen<A, string> {
      return yield* pipe(Schema.decodeUnknownEffect(response)(input.found), Effect.mapError(String));
    },
    *sendWithoutReply(request: ConvexRequest) {
      changes.push(request);
    },
  });
  const exit = await Effect.runPromiseExit(
    pipe(
      effunct(function* () {
        yield* (yield* backendModules.ConvexManagementApi).expirePreview({ deployment: DEPLOYMENT, previewIdentifier: "pr-42", minutes: input.minutes });
      })(),
      Effect.provide(pipe(ConvexManagementApiImpl.Layer, Layer.provideMerge(http))),
    ),
  );
  return { exit, changes };
}

const ExpiryChange = Schema.Struct({ expiresAt: Schema.Number });

test.each([{ minutes: PREVIEW_LIFETIME_MINUTES }, { minutes: UNLIMITED_PREVIEW_LIFETIME_MINUTES }])(
  "a pull request's own preview is deleted $minutes minutes from now",
  async ({ minutes }) => {
    const before = Date.now();
    const { exit, changes } = await expire({ found: PREVIEW, minutes });
    const after = Date.now();
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(changes.map(({ method, url }) => `${method} ${url}`)).toEqual(["PATCH https://api.convex.dev/v1/deployments/calm-newt-1"]);
    for (const change of changes) {
      const maybeBody = change.method === "GET" ? Option.none() : change.maybeBody;
      // Refuses any other field, since a PATCH changes each one it holds.
      const { expiresAt } = Schema.decodeUnknownSync(ExpiryChange, { onExcessProperty: "error" })(Option.getOrThrow(maybeBody));
      expect(expiresAt).toBeGreaterThanOrEqual(before + minutes * 60_000);
      expect(expiresAt).toBeLessThanOrEqual(after + minutes * 60_000);
    }
  },
);

test("a preview lasts 3 days, and at least the 30 minutes Convex asks for without its limits", () => {
  expect(PREVIEW_LIFETIME_MINUTES).toBe(4320);
  expect(UNLIMITED_PREVIEW_LIFETIME_MINUTES).toBeGreaterThan(30);
});

test.each([
  { name: "the production deployment", found: { ...PREVIEW, deploymentType: "prod", reference: "production" } },
  { name: "a named environment's deployment", found: { ...PREVIEW, deploymentType: "prod", reference: "staging" } },
  { name: "a production deployment that has the preview's reference", found: { ...PREVIEW, deploymentType: "prod" } },
  { name: "a development deployment", found: { ...PREVIEW, deploymentType: "dev", reference: "dev/someone" } },
  { name: "a custom deployment", found: { ...PREVIEW, deploymentType: "custom", reference: "custom" } },
  { name: "another pull request's preview", found: { ...PREVIEW, reference: "preview/pr-7" } },
  { name: "another deployment than the one asked about", found: { ...PREVIEW, name: "happy-otter-123" } },
])("$name never gets an expiry", async ({ found }) => {
  const { exit, changes } = await expire({ found, minutes: PREVIEW_LIFETIME_MINUTES });
  expect(Exit.isFailure(exit)).toBe(true);
  expect(JSON.stringify(exit)).toContain("Refusing to have Convex delete calm-newt-1");
  expect(changes).toEqual([]);
});

import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Record, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { effunct } from "effective-modules";
import { COMPLETE_MANIFEST, manifestText } from "../../public/manifest-text.test";
import { PackageJsonSchema } from "../../public/manifest";
import { backendModules } from "../index";
import { ClientPackageImpl } from "./impl";

/** What the hooks never reach, since `deploy` checks first; test/hooks.test.ts covers the client they do publish. */

test("a backend without convex in its dependencies publishes no client, rather than one that accepts any convex", async () => {
  const packageJson = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(
    manifestText({
      ...COMPLETE_MANIFEST,
      fields: Record.remove(COMPLETE_MANIFEST.fields, "dependencies"),
    }),
  );
  const result = await Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* () {
          yield* (yield* backendModules.ClientPackage).publish({
            packageJson,
            environment: "latest",
            context: {
              provider: "Github",
              repository: { owner: "o", name: "r" },
              sourceBranch: "main",
              sourceCommitSha: "a".repeat(40),
              event: { type: "COMMIT" },
            },
            urls: { convexCloud: "https://example.convex.cloud", convexSite: "https://example.convex.site" },
          });
        })(),
      ),
      // A file system with no operations: the refusal comes before anything is written.
      Effect.provide(pipe(ClientPackageImpl.Layer, Layer.provide(FileSystem.layerNoop({})), Layer.provide(FetchHttpClient.layer))),
    ),
  );
  expect(result).toEqual(
    expect.objectContaining({
      _tag: "Failure",
      failure: '"convex" must be in dependencies: the published client declares it as a peer dependency with the same range',
    }),
  );
});

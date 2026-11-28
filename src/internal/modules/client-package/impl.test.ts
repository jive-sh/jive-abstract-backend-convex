import { afterAll, beforeAll, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Exit, Layer, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PackageJsonSchema } from "../../public/manifest";
import { backendModules } from "../index";
import { ClientPackageImpl } from "./impl";

/**
 * The client publish goes through Jive's provisioning when the manifest says so. jive-abstract-library provisions by
 * running the jive CLI (`bun x @jive-sh/jive@… login --cicd`, then `… provision …`), so a fake `bun` first on PATH
 * stands in for it: it records each command, signs in, and refuses the provision. The manifest names a fake npm
 * registry in `publishConfig.registry`, so that no publish can reach npm whatever the code under test does.
 */

const workDir = mkdtempSync(join(tmpdir(), "jive-backend-convex-client-"));
const commandLog = join(workDir, "commands.log");
const fakeBin = join(workDir, "bin");
mkdirSync(fakeBin);
writeFileSync(join(fakeBin, "bun"), `#!/bin/sh\necho "$*" >> "${commandLog}"\n[ "$3" = provision ] && { echo "Jive refused: the test's Jive server refuses" >&2; exit 1; }\nexit 0\n`);
chmodSync(join(fakeBin, "bun"), 0o755);

const registryRequests: Array<{ method: string }> = [];
const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    registryRequests.push({ method: request.method });
    return new Response("refused by the test", { status: 403 });
  },
});

const originalDir = process.cwd();
const originalPath = process.env["PATH"];

beforeAll(() => {
  mkdirSync(join(workDir, "convex/_generated"), { recursive: true });
  for (const file of ["api.js", "api.d.ts", "dataModel.d.ts"]) writeFileSync(join(workDir, "convex/_generated", file), "export {};\n");
  process.chdir(workDir);
  process.env["PATH"] = `${fakeBin}${delimiter}${originalPath}`;
});

afterAll(() => {
  process.chdir(originalDir);
  process.env["PATH"] = originalPath;
  rmSync(workDir, { recursive: true, force: true });
  registry.stop(true);
});

const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)({
  $schema: "./package.schema.json",
  name: "@example/server",
  version: "0.1.0",
  license: "MIT",
  scripts: Object.fromEntries([
    "jive:cicd:get-config", "jive:cicd:build", "jive:cicd:audit", "jive:cicd:deploy:plan", "jive:cicd:upload-artifacts", "jive:cicd:deploy",
  ].map((hook) => [hook, "x"])),
  dependencies: { convex: "^1.48.0" },
  publishConfig: { registry: `http://127.0.0.1:${registry.port}/` },
  jive: {
    cicd: {
      deploy: { verb: "Deploy to", branches: { main: ["latest"] }, previews: false, sequentially: true },
      runsOnPullRequests: true,
      runsOn: "ubuntu-latest",
      requiredSecrets: ["CONVEX_DEPLOY_KEY"],
    },
    "backend-convex": {
      team: 1,
      project: "example",
      clientPackageName: "@example/server-client",
      region: "aws-us-east-1",
      environments: { latest: { environmentVariables: {}, customDomains: [] } },
      afterDeploy: null,
      provisionWithJive: { serverUrl: "https://api.jive.sh" },
    },
  },
});

test("a refusal from Jive stops the client publish before anything is packed or published", async () => {
  const exit = await Effect.runPromiseExit(pipe(
    effunct(function* () {
      yield* (yield* backendModules.ClientPackage).publish({
        packageJson,
        environment: "latest",
        context: { provider: "Github", repository: { owner: "o", name: "r" }, sourceBranch: "main", sourceCommitSha: "a".repeat(40), event: { type: "COMMIT" } },
        urls: { convexCloud: "https://example.convex.cloud", convexSite: "https://example.convex.site" },
      });
    })(),
    Effect.provide(pipe(ClientPackageImpl.Layer, Layer.provideMerge(BunFileSystem.layer))),
  ));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(JSON.stringify(exit)).toContain("could not provision @example/server-client");
  expect(JSON.stringify(exit)).toContain("nothing was published");

  const commands = readFileSync(commandLog, "utf8").trim().split("\n");
  expect(commands.some((command) => command.endsWith(" login --cicd"))).toBe(true);
  expect(commands.some((command) => command.includes(" provision connector-package-registry @example/server-client "))).toBe(true);
  expect(registryRequests).toEqual([]);
}, 120_000);

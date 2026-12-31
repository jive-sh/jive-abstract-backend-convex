import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { BuildPlan, UnifiedDeployPlan, type PipelineContext } from "jive-abstract-library";
import {
  COMPLETE_MANIFEST,
  COMPLETE_PLAN_MANIFEST,
  EMPTY_ENVIRONMENT,
  manifestText,
  planManifestText,
  type ManifestText,
  type PlanManifestText,
} from "../../public/manifest-text.test";
import { PackageJsonSchema } from "../../public/manifest";
import {
  computeBuildPlan,
  deploymentLink,
  deployOrderingFor,
  deployRunnerFor,
  deployVerbFor,
  requiredSecretsForDeployTask,
  selectDeployEnvironments,
} from "./plan-helpers";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const context = (sourceBranch: string, event: PipelineContext["event"]): PipelineContext => ({
  provider: "Github",
  repository: { owner: "example", name: "server" },
  sourceBranch,
  sourceCommitSha: SHA,
  event,
});

const decodeLegacy = (manifest: ManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(manifestText(manifest));
const decodePlan = (manifest: PlanManifestText) => Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(planManifestText(manifest));

const encodeBuildPlanStrict = Schema.encodeUnknownSync(BuildPlan, { onExcessProperty: "error" });
const encodeUnifiedDeployPlanStrict = Schema.encodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" });

test("the plan links to the declared HTTP site without reading deployment credentials", () => {
  const pkg = decodePlan({
    ...COMPLETE_PLAN_MANIFEST,
    backend: {
      ...COMPLETE_PLAN_MANIFEST.backend,
      credential: '"CONVEX_TEAM_ACCESS_TOKEN"',
      environments: JSON.stringify({
        latest: { ...EMPTY_ENVIRONMENT, customDomains: [{ domain: "api.example.com", destination: "convexSite", canonical: true }] },
      }),
    },
  });
  expect(deploymentLink(pkg, "latest")).toBe("https://api.example.com");
});

describe("computeBuildPlan", () => {
  test("keeps production credentials out of the base build", () => {
    const serverPkg = decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: { ...COMPLETE_PLAN_MANIFEST.backend, credential: '"CONVEX_DEPLOY_KEY"' },
    });

    const mainCommit = computeBuildPlan({ packageJson: serverPkg, maybeContext: Option.some(context("main", { type: "COMMIT" })) });
    expect(encodeBuildPlanStrict(mainCommit)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    const prWithoutPreview = computeBuildPlan({
      packageJson: serverPkg,
      maybeContext: Option.some(context("feature/x", { type: "PULL_REQUEST", id: "42", destinationBranch: "main" })),
    });
    expect(encodeBuildPlanStrict(prWithoutPreview)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    const featurePush = computeBuildPlan({
      packageJson: serverPkg,
      maybeContext: Option.some(context("feature/x", { type: "COMMIT" })),
    });
    expect(encodeBuildPlanStrict(featurePush)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    const localNoContext = computeBuildPlan({ packageJson: serverPkg, maybeContext: Option.none() });
    expect(encodeBuildPlanStrict(localNoContext)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("leaves preview credentials to the deploy job", () => {
    const previewPkg = decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: {
        ...COMPLETE_PLAN_MANIFEST.backend,
        environments: JSON.stringify({ Staging: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }),
      },
    });
    const prPlan = computeBuildPlan({
      packageJson: previewPkg,
      maybeContext: Option.some(context("feature/x", { type: "PULL_REQUEST", id: "7", destinationBranch: "main" })),
    });
    expect(encodeBuildPlanStrict(prPlan)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("respects legacy jive.cicd runsOnPullRequests: false and custom runsOn", () => {
    const raw = manifestText(COMPLETE_MANIFEST)
      .replace('"runsOnPullRequests":true', '"runsOnPullRequests":false')
      .replace('"runsOn":"ubuntu-latest"', '"runsOn":"ubuntu-24.04"');
    const pkg = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(raw);

    const prSkipped = computeBuildPlan({
      packageJson: pkg,
      maybeContext: Option.some(context("feature/x", { type: "PULL_REQUEST", id: "9", destinationBranch: "main" })),
    });
    expect(encodeBuildPlanStrict(prSkipped)).toEqual({
      tasks: [],
      ordering: "parallel",
    });

    const mainPlan = computeBuildPlan({
      packageJson: pkg,
      maybeContext: Option.some(context("main", { type: "COMMIT" })),
    });
    expect(encodeBuildPlanStrict(mainPlan)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-24.04", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });
});

describe("selectDeployEnvironments and deploy task metadata", () => {
  test("plan-mode manifest selects non-Preview environments on main and Preview on PR / non-main manual runs", () => {
    const pkg = decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: {
        ...COMPLETE_PLAN_MANIFEST.backend,
        environments: JSON.stringify({
          Staging: {
            ...EMPTY_ENVIRONMENT,
            environmentVariables: {
              BACKEND_TOKEN: { fromSecret: "CONVEX_TEAM_ACCESS_TOKEN" },
              EXTRA_KEY: { fromSecret: "EXTRA_SECRET" },
            },
          },
          Production: EMPTY_ENVIRONMENT,
          Preview: EMPTY_ENVIRONMENT,
        }),
      },
    });

    expect(selectDeployEnvironments(pkg, context("main", { type: "COMMIT" }))).toEqual(["Staging", "Production"]);
    expect(selectDeployEnvironments(pkg, context("main", { type: "DIRECT_WORKFLOW_RUN" }))).toEqual(["Staging", "Production"]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "COMMIT" }))).toEqual([]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "DIRECT_WORKFLOW_RUN" }))).toEqual(["Preview"]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "PULL_REQUEST", id: "12", destinationBranch: "main" }))).toEqual(["Preview"]);

    expect(deployRunnerFor(pkg)).toBe("ubuntu-latest");
    expect(deployVerbFor(pkg)).toBe("Deploy to");
    expect(deployOrderingFor(pkg)).toBe("sequential");
    expect(requiredSecretsForDeployTask(pkg, "Staging")).toEqual(["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN", "EXTRA_SECRET"]);
    expect(requiredSecretsForDeployTask(pkg, "Production")).toEqual(["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"]);

    const samplePlan = {
      tasks: [
        {
          name: `${deployVerbFor(pkg)} Staging`,
          environment: "Staging",
          url: "https://happy-otter-123.convex.site",
          runsOn: deployRunnerFor(pkg),
          requiredSecrets: [...requiredSecretsForDeployTask(pkg, "Staging")],
        },
      ],
      ordering: deployOrderingFor(pkg),
    };
    expect(encodeUnifiedDeployPlanStrict(samplePlan)).toEqual(samplePlan);
  });

  test("each deploy job lists only the Convex credential of its own environment", () => {
    const Preview = { ...EMPTY_ENVIRONMENT, credential: "CONVEX_TEAM_ACCESS_TOKEN" };
    const pkg = decodePlan({
      ...COMPLETE_PLAN_MANIFEST,
      backend: {
        ...COMPLETE_PLAN_MANIFEST.backend,
        credential: '"CONVEX_DEPLOY_KEY"',
        environments: JSON.stringify({ latest: EMPTY_ENVIRONMENT, Preview }),
      },
    });
    expect(requiredSecretsForDeployTask(pkg, "Preview")).toEqual(["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"]);
    expect(requiredSecretsForDeployTask(pkg, "latest")).toEqual(["CONVEX_DEPLOY_KEY", "NPM_TOKEN"]);
  });

  test("legacy jive.cicd manifest honors custom branches, ordering, verb, and requiredSecrets", () => {
    const raw = manifestText({
      ...COMPLETE_MANIFEST,
      branches: { release: ["Staging", "Production"] },
      previews: true,
      requiredSecrets: ["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"],
      backend: {
        ...COMPLETE_MANIFEST.backend,
        environments: JSON.stringify({ Staging: EMPTY_ENVIRONMENT, Production: EMPTY_ENVIRONMENT, Preview: EMPTY_ENVIRONMENT }),
      },
    })
      .replace('"sequentially":true', '"sequentially":false')
      .replace('"verb":"Deploy to"', '"verb":"Ship"');
    const pkg = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(raw);

    expect(selectDeployEnvironments(pkg, context("release", { type: "COMMIT" }))).toEqual(["Staging", "Production"]);
    expect(selectDeployEnvironments(pkg, context("main", { type: "COMMIT" }))).toEqual([]);
    expect(selectDeployEnvironments(pkg, context("main", { type: "DIRECT_WORKFLOW_RUN" }))).toEqual(["Preview"]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "PULL_REQUEST", id: "5", destinationBranch: "main" }))).toEqual(["Preview"]);
    expect(deployOrderingFor(pkg)).toBe("parallel");
    expect(deployVerbFor(pkg)).toBe("Ship");
    expect(requiredSecretsForDeployTask(pkg, "Staging")).toEqual(["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"]);
  });

  test("legacy manifest without previews skips PR and unmapped manual runs", () => {
    const pkg = decodeLegacy(COMPLETE_MANIFEST);
    expect(selectDeployEnvironments(pkg, context("main", { type: "COMMIT" }))).toEqual(["latest"]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "DIRECT_WORKFLOW_RUN" }))).toEqual([]);
    expect(selectDeployEnvironments(pkg, context("feature/x", { type: "PULL_REQUEST", id: "5", destinationBranch: "main" }))).toEqual([]);
  });
});

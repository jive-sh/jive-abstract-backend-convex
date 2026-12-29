import { Array as Arr, Option, Record } from "effect";
import { PREVIEW_ENVIRONMENT, isEnvironment, type BuildPlan, type PipelineContext, type PlanOrdering, type RunsOn } from "jive-abstract-library";
import { BACKEND_CONVEX_KEY, credentialSecretOf, requiredSecretsOf, type PackageJson } from "../../public/manifest";
import { BASE_BUILD_TARGET } from "./build-target";

const DEFAULT_RUNNER = "ubuntu-latest";
const DEFAULT_DEPLOY_VERB = "Deploy to";
const MAIN_BRANCH = "main";
const NPM_TOKEN_SECRET = "NPM_TOKEN";

function dedupeSecrets(secrets: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const secret of secrets) {
    if (seen.has(secret)) continue;
    seen.add(secret);
    result.push(secret);
  }
  return result;
}

export function deployRunnerFor(packageJson: PackageJson): RunsOn {
  return Option.match(packageJson.jive.cicd, {
    onNone: () => DEFAULT_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });
}

export function runsOnPullRequestsFor(packageJson: PackageJson): boolean {
  return Option.match(packageJson.jive.cicd, {
    onNone: () => true,
    onSome: (cicd) => cicd.runsOnPullRequests,
  });
}

export function deployVerbFor(packageJson: PackageJson): string {
  return Option.match(packageJson.jive.cicd, {
    onNone: () => DEFAULT_DEPLOY_VERB,
    onSome: (cicd) => cicd.deploy.verb,
  });
}

export function deployOrderingFor(packageJson: PackageJson): PlanOrdering {
  return Option.match(packageJson.jive.cicd, {
    onNone: () => "sequential" as const,
    onSome: (cicd) => (cicd.deploy.sequentially ? "sequential" : "parallel"),
  });
}

/**
 * Selects the ordered list of Convex environments to deploy for `context`.
 *
 * When legacy `jive.cicd` is present, honors `jive.cicd.deploy.branches` and `jive.cicd.deploy.previews`.
 * When `jive.cicd` is omitted, deploys all non-Preview entries in `jive["backend-convex"].environments` on `main`
 * (`COMMIT` / `DIRECT_WORKFLOW_RUN`), and deploys the `Preview` entry (when declared) on pull requests and
 * manual runs on non-`main` branches.
 */
export function selectDeployEnvironments(packageJson: PackageJson, context: PipelineContext): ReadonlyArray<string> {
  if (Option.isSome(packageJson.jive.cicd)) {
    const { branches, previews } = packageJson.jive.cicd.value.deploy;
    if (context.event.type === "PULL_REQUEST") {
      return previews ? ["Preview"] : [];
    }
    const maybeBranchTargets = Record.get(branches, context.sourceBranch);
    if (Option.isSome(maybeBranchTargets)) {
      return maybeBranchTargets.value;
    }
    if (context.event.type === "DIRECT_WORKFLOW_RUN" && previews) {
      return ["Preview"];
    }
    return [];
  }

  const environmentNames = Object.keys(packageJson.jive[BACKEND_CONVEX_KEY].environments);
  const maybePreview = Arr.findFirst(environmentNames, (name) => isEnvironment(name, PREVIEW_ENVIRONMENT));
  const mainEnvironments = environmentNames.filter((name) => !isEnvironment(name, PREVIEW_ENVIRONMENT));

  if (context.event.type === "PULL_REQUEST") {
    return Option.toArray(maybePreview);
  }
  if (context.sourceBranch === MAIN_BRANCH) {
    return mainEnvironments;
  }
  if (context.event.type === "DIRECT_WORKFLOW_RUN") {
    return Option.toArray(maybePreview);
  }
  return [];
}

/**
 * The secrets `assemble` needs to run unified `deploy-plan`: only the Convex credential, and only when this run
 * will actually plan at least one deployment (so non-deploying branches and non-preview PRs receive no secrets).
 */
export function requiredSecretsForAssemble(packageJson: PackageJson, maybeContext: Option.Option<PipelineContext>): ReadonlyArray<string> {
  const maybeCredential = credentialSecretOf(packageJson);
  if (Option.isNone(maybeCredential)) return [];
  const willPlanDeploy = Option.match(maybeContext, {
    onNone: () => Object.keys(packageJson.jive[BACKEND_CONVEX_KEY].environments).length > 0,
    onSome: (context) => selectDeployEnvironments(packageJson, context).length > 0,
  });
  return willPlanDeploy ? [maybeCredential.value] : [];
}

/**
 * The secrets a `deploy` job needs for `environment`: in legacy mode, `jive.cicd.requiredSecrets`; in plan-driven
 * mode without `jive.cicd`, the Convex credential, `NPM_TOKEN` (for publishing the client package), and every
 * `fromSecret` variable declared on that environment.
 */
export function requiredSecretsForDeployTask(packageJson: PackageJson, environment: string): ReadonlyArray<string> {
  if (Option.isSome(packageJson.jive.cicd)) {
    return dedupeSecrets(requiredSecretsOf(packageJson.jive.cicd.value));
  }
  const maybeCredential = credentialSecretOf(packageJson);
  const envFromSecrets = Option.match(Record.get(packageJson.jive[BACKEND_CONVEX_KEY].environments, environment), {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (config) => Object.values(config.environmentVariables).flatMap((spec) => ("fromSecret" in spec ? [spec.fromSecret] : [])),
  });
  return dedupeSecrets([...Option.toArray(maybeCredential), NPM_TOKEN_SECRET, ...envFromSecrets]);
}

/** Computes the plan-driven CI/CD `BuildPlan` for a Convex backend package. */
export function computeBuildPlan(input: { readonly packageJson: PackageJson; readonly maybeContext: Option.Option<PipelineContext> }): BuildPlan {
  const { packageJson, maybeContext } = input;
  const isPullRequest = Option.exists(maybeContext, (context) => context.event.type === "PULL_REQUEST");
  if (isPullRequest && !runsOnPullRequestsFor(packageJson)) {
    return { tasks: [], ordering: "parallel" };
  }
  const runsOn = deployRunnerFor(packageJson);
  return {
    tasks: [{ id: BASE_BUILD_TARGET, runsOn, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: {
      runsOn,
      requiredSecrets: [...requiredSecretsForAssemble(packageJson, maybeContext)],
    },
  };
}

import { Array as Arr, Option, Record } from "effect";
import { PREVIEW_ENVIRONMENT, isEnvironment, type BuildPlan, type PipelineContext, type PlanOrdering, type RunsOn } from "jive-abstract-library";
import { NPM_TOKEN_SECRET } from "../../common/constants";
import { BACKEND_CONVEX_KEY, credentialSecretOf, requiredSecretsOf, type PackageJson } from "../../public/manifest";
import { BASE_BUILD_TARGET } from "./build-target";

const DEFAULT_RUNNER = "ubuntu-latest";
const DEFAULT_DEPLOY_VERB = "Deploy to";
const MAIN_BRANCH = "main";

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

/** A GitHub environment link is display metadata. Resolving or creating a deployment belongs to the authenticated deploy job. */
export function deploymentLink(packageJson: PackageJson, environment: string): string {
  const backend = packageJson.jive[BACKEND_CONVEX_KEY];
  const maybeSite = Option.flatMap(Record.get(backend.environments, environment), (config) =>
    Arr.findFirst(config.customDomains, (domain) => domain.destination === "convexSite"),
  );
  return Option.match(maybeSite, {
    onSome: ({ domain }) => `https://${domain}`,
    onNone: () => `https://www.npmjs.com/package/${backend.clientPackageName}`,
  });
}

/**
 * The secrets a `deploy` job needs for `environment`: in legacy mode, `jive.cicd.requiredSecrets`; in plan-driven
 * mode without `jive.cicd`, the Convex credential that environment deploys with, `NPM_TOKEN` (for publishing the client
 * package), and every `fromSecret` variable declared on that environment.
 */
export function requiredSecretsForDeployTask(packageJson: PackageJson, environment: string): ReadonlyArray<string> {
  if (Option.isSome(packageJson.jive.cicd)) {
    return dedupeSecrets(requiredSecretsOf(packageJson.jive.cicd.value));
  }
  const maybeCredential = credentialSecretOf(packageJson, environment);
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
  };
}

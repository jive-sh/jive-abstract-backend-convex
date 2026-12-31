import { PREVIEW_ENVIRONMENT, branchPreviewIdentifier, isEnvironment, type PipelineContext } from "jive-abstract-library";

/**
 * Which Convex deployment one environment of one pipeline run lands on. A named environment is one
 * production-type deployment, referenced by its name in lowercase; Preview is one preview deployment per
 * pull request, or per branch for a manual run, which Convex deletes at the expiry its last deploy set.
 */
export type DeploymentTarget = { readonly _tag: "Production"; readonly reference: string } | { readonly _tag: "Preview"; readonly previewIdentifier: string };

export function deploymentTargetFor(environment: string, context: PipelineContext): DeploymentTarget {
  if (!isEnvironment(environment, PREVIEW_ENVIRONMENT)) {
    return { _tag: "Production", reference: environment.toLowerCase() };
  }
  return {
    _tag: "Preview",
    previewIdentifier: context.event.type === "PULL_REQUEST" ? `pr-${context.event.id}` : branchPreviewIdentifier(context.sourceBranch),
  };
}

export function describeTarget(target: DeploymentTarget): string {
  return target._tag === "Production" ? `deployment "${target.reference}"` : `preview deployment "${target.previewIdentifier}"`;
}

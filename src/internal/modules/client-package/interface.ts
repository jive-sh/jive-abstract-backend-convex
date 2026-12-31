import type { EffectGen } from "effective-modules";
import type { DeployPlan, PipelineContext } from "jive-abstract-library";
import type { PackageJson } from "../../public/manifest";
import type { CanonicalUrls } from "../convex-deployment-api/interface";

/**
 * The npm package a Convex backend publishes for its callers: the generated `api` and data model types, the URLs of
 * the one deployment those functions were pushed to, and the exports of the module `clientExports` names. It is
 * published under `clientPackageName`, once per environment, under that environment's dist-tag, so the version a
 * caller installs names the deployment it talks to.
 */
export interface IClientPackage {
  /**
   * Checks what publishing will need before anything is deployed: `convex.json` asks for static codegen, so
   * the generated types stand alone without the backend's source, `convex` is a dependency, and the module
   * `clientExports` names works on its own.
   */
  checkPublishable(packageJson: PackageJson): EffectGen<void, string>;
  /**
   * Whether this environment's client version still needs publishing: nothing when its registry already lists
   * it, as after a push without a version bump. The functions deploy either way; only the client is skipped.
   */
  plan(input: { readonly packageJson: PackageJson; readonly environment: string; readonly context: PipelineContext }): EffectGen<DeployPlan, string>;
  /** Assembles the client from the freshly pushed `convex/_generated` and publishes it. */
  publish(input: {
    readonly packageJson: PackageJson;
    readonly environment: string;
    readonly context: PipelineContext;
    readonly urls: CanonicalUrls;
  }): EffectGen<void, string>;
  /**
   * Points the npm tag of the run's branch (`previewBranchTag`) at this commit's client, which must be published. Without
   * `NPM_TOKEN` it warns and sets none.
   */
  tagPreviewBranch(input: { readonly packageJson: PackageJson; readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string>;
}

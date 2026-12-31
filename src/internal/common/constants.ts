export const CLI_CMD_NAME = "jive-backend-convex";
/** The variable naming the environment a deploy job deploys, as Jive's CI/CD contract passes it. */
export const DEPLOY_ENVIRONMENT_VARIABLE = "JIVE_DEPLOY_ENVIRONMENT";
export const CONVEX_MANAGEMENT_API_URL = "https://api.convex.dev/v1";
/** Where `deploy` assembles the client package before publishing it; under dist/ so it is never committed. */
export const CLIENT_PACKAGE_DIR = "dist/client";
export const CONVEX_GENERATED_DIR = "convex/_generated";
export const CONVEX_CONFIG_FILE = "convex.json";
/** Convex refuses an expiry less than 30 minutes away; the margin covers clock skew. */
export const DEPLOY_KEY_LIFETIME_MINUTES = 35;
/** How long Convex keeps a preview after its last deploy. Convex refuses more than the team's plan keeps previews, 5 days at the least. */
export const PREVIEW_LIFETIME_MINUTES = 3 * 24 * 60;
/** How long a preview lasts whose usage limits could not be set. Convex refuses an expiry less than 30 minutes away here too. */
export const UNLIMITED_PREVIEW_LIFETIME_MINUTES = 35;
/**
 * The API the `convex` CLI itself calls to learn which deployment a deploy key names
 * (`deployment/url_for_key`, `deployment/team_and_project_for_key`; convex 1.48.0, `cli/lib/deploymentSelection.ts`).
 * Convex does not document it; it is the only way a deploy key alone finds its deployment.
 */
export const CONVEX_CLI_API_URL = "https://api.convex.dev/api";
export const NPM_REGISTRY_URL = "https://registry.npmjs.org";
/** The npm token a deploy job publishes the client with. */
export const NPM_TOKEN_SECRET = "NPM_TOKEN";

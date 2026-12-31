/**
 * The public surface of this abstract: the package.json shape a Convex backend package must have, plus the shared
 * Convex query-scan lint rules (`no-convex-full-table-scan`, `no-convex-unbounded-read`) run by `jive-backend-convex
 * cicd audit` and exported for other Convex abstracts and component packages to consume directly.
 */
export {
  BACKEND_CONVEX_KEY,
  BackendConvexSchema,
  ConvexCredentialSecretSchema,
  DEPLOY_KEY_SECRET,
  JivePackageConfig,
  PackageJsonSchema,
  TEAM_ACCESS_TOKEN_SECRET,
  type BackendConvexConfig,
  type ConvexCredentialSecret,
  type CustomDomain,
  type EnvironmentConfig,
  type EnvironmentVariable,
  type GeneratedValue,
  type PackageJson,
  type RequestDestination,
  type UsageLimits,
} from "./internal/public/manifest";

export {
  CONVEX_SCAN_RULES,
  auditConvexScans,
  findConvexScanProblems,
  formatConvexScanFindings,
  type ConvexScanFinding,
  type ConvexScanInput,
  type ConvexScanRule,
} from "./internal/public/convex-scans";

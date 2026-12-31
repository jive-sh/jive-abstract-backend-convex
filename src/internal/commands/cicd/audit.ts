import { Effect, Layer, Option } from "effect";
import { AuditBuildTargetMode, BaseAuditMode, defineAuditCommand } from "jive-abstract-library";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { CONVEX_CONFIG_FILE } from "../../common/constants";
import { isConvexScanSourceFile, runConvexScanChecks } from "../../public/convex-scans";
import { PackageJsonSchema } from "../../public/manifest";
import { validateBuildTargetValue } from "./build-target";

export const audit = defineAuditCommand({
  abstraction: PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, type-check, test, lint, format-check, and verify Convex query scan rules on the package's own code",
  layer: Layer.empty,
  maybeManifest: Option.some({
    schema: PackageJsonSchema,
    maybeJsonSchema: Option.none(),
    validate: () => Effect.void,
  }),
  globalInputMatchers: [(path) => path === CONVEX_CONFIG_FILE],
  lintExtensions: [
    {
      id: "convex-scans",
      timingStep: "audit:lint-scans",
      match: isConvexScanSourceFile,
      run: ({ context, maybeFiles }) => runConvexScanChecks({ rootDir: context.rootDir, maybeFiles }),
    },
  ],
  phases: [],
  buildTargetMode: AuditBuildTargetMode.Custom({
    handle: (target) => Effect.as(validateBuildTargetValue(target), "continue" as const),
  }),
  baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
});

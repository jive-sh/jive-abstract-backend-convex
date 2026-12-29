import { Option } from "effect";
import { runLibraryHook } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { auditConvexScans } from "../../public/convex-scans";
import { validateBuildTarget } from "./build-target";

export const audit = makeCicdCommand(
  "audit",
  "type-check, test, lint, format-check, and verify Convex query scan rules on the package's own code",
  function* () {
    yield* validateBuildTarget();
    yield* runLibraryHook("audit");
    yield* auditConvexScans({
      rootDir: process.cwd(),
      maybeFiles: Option.none(),
    });
  },
);

import { Option } from "effect";
import { Cli } from "jive-abstract-library";
import { auditConvexScans } from "../public/convex-scans";

/** `jive-backend-convex lint-scans`: enforces Convex query scan rules on the current package. */
export const lintScans = Cli.command({
  description: "verify Convex query scan rules (no-convex-full-table-scan, no-convex-unbounded-read) on this package",
  flags: {},
  *run() {
    yield* auditConvexScans({
      rootDir: process.cwd(),
      maybeFiles: Option.none(),
    });
  },
});

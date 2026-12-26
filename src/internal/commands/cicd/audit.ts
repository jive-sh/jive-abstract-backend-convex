import { runLibraryHook } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";

export const audit = makeCicdCommand("audit", "type-check, test, lint and format-check the package's own code, its Convex functions included", function* () {
  yield* runLibraryHook("audit");
});

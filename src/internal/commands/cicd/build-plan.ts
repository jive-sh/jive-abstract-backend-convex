import { makeBuildPlanCommand } from "../../common/command";
import { backendModules } from "../../modules";
import { computeBuildPlan } from "./plan-helpers";

export const buildPlan = makeBuildPlanCommand(
  "build-plan",
  "validate package.json and print the CI/CD build plan as JSON for Jive's context job",
  function* (maybeContext) {
    const packageJson = yield* (yield* backendModules.Package).load();
    return computeBuildPlan({ packageJson, maybeContext });
  },
);

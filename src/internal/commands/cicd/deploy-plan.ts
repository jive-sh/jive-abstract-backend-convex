import { Effect, Option, Record, Schema, pipe } from "effect";
import { DeployPlan, UnifiedDeployPlan, currentEnvironment } from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { jobVariables } from "../../common/job-variables";
import { backendModules } from "../../modules";
import { deployOrderingFor, deployRunnerFor, deployVerbFor, requiredSecretsForDeployTask, selectDeployEnvironments } from "./plan-helpers";

const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
  function* (context) {
    const backend = yield* backendModules.Backend;
    const maybeEnvironment = yield* Effect.sync(() => Record.get(jobVariables(currentEnvironment()), DEPLOY_ENVIRONMENT_ENV_VAR_NAME));

    if (Option.isSome(maybeEnvironment)) {
      const url = yield* backend.url({ environment: maybeEnvironment.value, context });
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })({ deploy: true, url }),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    const packageJson = yield* (yield* backendModules.Package).load();
    const environments = selectDeployEnvironments(packageJson, context);
    const ordering = deployOrderingFor(packageJson);

    if (environments.length === 0) {
      yield* Effect.log(`Skipping deploy: branch "${context.sourceBranch}" on event ${context.event.type} has no configured deploy targets`);
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })({ tasks: [], ordering }),
        Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    const verb = deployVerbFor(packageJson);
    const runsOn = deployRunnerFor(packageJson);
    const tasks = [];
    for (const environment of environments) {
      const url = yield* backend.url({ environment, context });
      tasks.push({
        name: `${verb} ${environment}`,
        environment,
        url,
        runsOn,
        requiredSecrets: [...requiredSecretsForDeployTask(packageJson, environment)],
      });
    }

    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })({ tasks, ordering }),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);

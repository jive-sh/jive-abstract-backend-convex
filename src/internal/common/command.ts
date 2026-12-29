import { makeCicdCommandFactory, type CicdCommandFactory } from "jive-abstract-library";
import { name as PACKAGE_NAME } from "../../../package.json";
import type { BackendModules } from "../modules";
import { layerLive } from "./layer";

export const {
  makeCicdCommand,
  makeBuildPlanCommand,
  makePipelineCommand,
  makeDeployCommand,
  makeDeployPlanCommand,
  makeUnifiedDeployPlanCommand,
}: CicdCommandFactory<BackendModules> = makeCicdCommandFactory(layerLive, { abstraction: PACKAGE_NAME });

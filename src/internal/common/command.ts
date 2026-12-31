import type { Layer } from "effect";
import { makeCicdCommandFactory, type CicdCommandFactory } from "jive-abstract-library";
import { name as PACKAGE_NAME } from "../../../package.json";
import { layerLive } from "./layer";

export const {
  makeCicdCommand,
  makeBuildPlanCommand,
  makePipelineCommand,
  makeDeployCommand,
  makeDeployPlanCommand,
  makeUnifiedDeployPlanCommand,
}: CicdCommandFactory<Layer.Success<typeof layerLive>> = makeCicdCommandFactory(layerLive, { abstraction: PACKAGE_NAME });

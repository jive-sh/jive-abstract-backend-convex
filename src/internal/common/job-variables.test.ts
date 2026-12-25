import { expect, test } from "bun:test";
import { jobVariables } from "./job-variables";

test("an empty variable is one the job does not have", () => {
  expect(jobVariables({ CONVEX_DEPLOY_KEY: "", NPM_TOKEN: "npm-token", PADDED: " " })).toEqual({ NPM_TOKEN: "npm-token", PADDED: " " });
});

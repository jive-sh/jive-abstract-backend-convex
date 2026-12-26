import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { prepareClientExports } from "./client-exports";

const prepare = (source: string) =>
  Effect.runSync(Effect.result(prepareClientExports({ path: "shared/choices.ts", source, namesTaken: ["api", "convexUrl", "Doc"] })));

const accepted: ReadonlyArray<{ readonly name: string; readonly source: string; readonly js: string }> = [
  { name: "constants, without their comments", source: '/** Choices. */\nexport const A = ["x"] as const;\n', js: 'export const A = ["x"];\n' },
  { name: "types alone", source: "export type A = 1;\n", js: "export {};\n" },
  { name: "names listed at the end", source: "const a = 1;\nexport { a as b };\n", js: "const a = 1;\nexport { a as b };\n" },
  { name: "an environment read as it is", source: "export const a = process.env;\n", js: "export const a = process.env;\n" },
  {
    name: "a name taken by the client that it keeps to itself",
    source: "const api = 1;\nexport const a = api;\n",
    js: "const api = 1;\nexport const a = api;\n",
  },
];
test.each([...accepted])("ships $name", ({ source, js }) => {
  expect(prepare(source)).toEqual(Result.succeed({ source, js }));
});

const imports = (module: string) => `shared/choices.ts imports "${module}", but the client ships it alone: declare what it needs in it`;
const ownName = (name: string) => `shared/choices.ts exports ${name}, which is the client's own: give it another name`;

const refused: ReadonlyArray<{ readonly name: string; readonly source: string; readonly problem: string }> = [
  { name: "an import", source: 'import { v } from "convex/values";\nexport const a = v;\n', problem: imports("convex/values") },
  { name: "an import of a type", source: 'import type { Doc } from "./doc";\nexport type A = Doc;\n', problem: imports("./doc") },
  { name: "a type taken from another module", source: 'export type A = import("./doc").Doc;\n', problem: imports("./doc") },
  { name: "another module's exports", source: 'export const a = 1;\nexport * from "./more";\n', problem: imports("./more") },
  { name: "a module loaded as it runs", source: 'export const a = () => import("./later");\n', problem: imports("./later") },
  { name: "a reference to types", source: '/// <reference types="node" />\nexport const a = 1;\n', problem: imports("node") },
  { name: "a reference to a file", source: '/// <reference path="./globals.d.ts" />\nexport const a = 1;\n', problem: imports("./globals.d.ts") },
  { name: "nothing exported", source: "const a = 1;\n", problem: "shared/choices.ts exports nothing" },
  { name: "an empty list of exports", source: "export {};\n", problem: "shared/choices.ts exports nothing" },
  {
    name: "a default export",
    source: "export default 1;\n",
    problem: "shared/choices.ts has a default export, which the client can't pass on: give it a name",
  },
  {
    name: "the client's own names, values and types",
    source: "export const { api } = { api: 1 };\nexport interface Doc {}\n",
    problem: `${ownName("api")}\n${ownName("Doc")}`,
  },
  {
    name: "a syntax error, saying where",
    source: "export const a = 1;\nexport const b = ;\n",
    problem: "shared/choices.ts is not valid TypeScript:\nshared/choices.ts(2,18): error TS1109: Expression expected.",
  },
];
describe("refuses", () => {
  test.each([...refused])("$name", ({ source, problem }) => {
    expect(prepare(source)).toEqual(Result.fail(problem));
  });
});

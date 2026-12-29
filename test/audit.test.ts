import { afterAll, describe, expect, test } from "bun:test";
import { Record } from "effect";
import { CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The audit hook as a Convex backend's pipeline runs it, in a copy of the backend in test/fixture that is installed and in
 * git: as it is, then with one mistake at a time, each of which must fail it.
 */

// An audit starts a type check, a test run and the linter, and these tests run them side by side.
const TIMEOUT_MS = 180_000;

const checkout = resolve(import.meta.dir, "..");
const CLI = join(checkout, "src/entrypoints/jive-backend-convex.ts");
const ABSTRACT = "jive-abstract-backend-convex";
/** Outside this repository, whose .gitignore and node_modules folder would hide a backend in it from the linter. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "backend-convex-audit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** This process's environment without Convex credentials or outer Jive CI variables, and with CI telemetry disabled for isolated test subprocesses. */
const environment: Readonly<Record<string, string>> = {
  ...Record.filter(currentEnvironment(), (_, name) => !name.startsWith("CONVEX_") && !name.startsWith("JIVE_")),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
};

async function run(
  command: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const child = Bun.spawn([...command], {
    cwd,
    env: { ...environment, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, output: stdout + stderr };
}

/** A copy of the fixture as a clone and `bun install` leave it: this checkout stands in for the abstract, and what it has installed for the rest. */
async function newBackend(name: string): Promise<string> {
  const backend = join(scratch, name);
  cpSync(join(import.meta.dir, "fixture"), backend, {
    recursive: true,
    filter: (source) => !source.endsWith("node_modules"),
  });
  writeFileSync(join(backend, ".gitignore"), "node_modules\n");
  mkdirSync(join(backend, "node_modules"));
  const installed = join(checkout, "node_modules");
  for (const entry of readdirSync(installed).filter((each) => each !== ABSTRACT)) symlinkSync(join(installed, entry), join(backend, "node_modules", entry));
  symlinkSync(checkout, join(backend, "node_modules", ABSTRACT));
  expect((await run(["git", "init", "--quiet", "."], backend)).exitCode).toBe(0);
  return backend;
}

async function audit(backend: string, extraEnv: Readonly<Record<string, string>> = {}): Promise<{ readonly exitCode: number; readonly output: string }> {
  expect((await run(["git", "add", "--all"], backend)).exitCode).toBe(0);
  return await run([process.execPath, CLI, "cicd", "audit"], backend, extraEnv);
}

describe("audit", () => {
  test.concurrent(
    "passes a backend as it is, having type-checked, linted and format-checked its functions",
    async () => {
      const { exitCode, output } = await audit(await newBackend("as-it-is"));
      expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({
        exitCode: 0,
        output: "",
      });
      expect(output).toContain("--noEmit -p tsconfig.json");
      expect(output).toContain("Nothing to test: the package has no test file");
      expect(output).toContain("Checking 4 files with the settings in ");
      expect(output).toContain("0 problem(s) in 4 files");
      expect(output).toContain("0 Convex query scan problem(s)");
      // Nothing is left out: no dependency is missing, and the type check reads every file.
      expect(output).not.toContain("leave out");
      expect(output).not.toContain("The type check doesn't read");
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "passes when JIVE_BUILD_TARGET is base and fails on an unknown target",
    async () => {
      const backend = await newBackend("build-target-base");
      const okBase = await audit(backend, { JIVE_BUILD_TARGET: "base" });
      expect({ exitCode: okBase.exitCode, output: okBase.exitCode === 0 ? "" : okBase.output }).toEqual({
        exitCode: 0,
        output: "",
      });
      const badTarget = await audit(backend, { JIVE_BUILD_TARGET: "darwin-arm64" });
      expect(badTarget.exitCode).toBe(1);
      expect(badTarget.output).toContain('Unknown JIVE_BUILD_TARGET "darwin-arm64". Expected "base".');
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "passes a component whose files Convex generated with names nothing uses",
    async () => {
      const backend = await newBackend("generated-component");
      const generated = join(backend, "convex/components/counter/_generated");
      mkdirSync(generated, { recursive: true });
      writeFileSync(join(generated, "dataModel.ts"), 'import type { AnyDataModel } from "convex/server";\n\nexport type TableNames = string;\n');
      const { exitCode, output } = await audit(backend);
      expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({
        exitCode: 0,
        output: "",
      });
    },
    TIMEOUT_MS,
  );

  const mistakes: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly text: string;
    readonly says: ReadonlyArray<string>;
  }> = [
    {
      name: "a name nothing uses in a function, which only the lint looks for",
      file: "convex/broken.ts",
      text: 'import { Option } from "effect";\n\nexport const broken = (unused: number) => 1;\n',
      says: ["'Option'", "'unused'", "✗ bun lint failed"],
    },
    {
      name: "a null in a function",
      file: "convex/broken.ts",
      text: "export const broken = null;\n",
      says: ["null is banned", "convex/broken.ts:1:23", "✗ bun lint failed"],
    },
    {
      name: "a value Convex says can be null that is used as it comes",
      file: "convex/broken.ts",
      text: 'import { query } from "./_generated/server";\n\nexport const broken = query({ args: {}, handler: async (ctx) => [await ctx.db.query("deploys").withIndex("by_creation_time").first()] });\n',
      says: ["This can be null: pass it to Option.fromNullOr right here.  no-inferred-nullish", "convex/broken.ts:3:66", "✗ type-aware rules failed"],
    },
    {
      name: "an Option whose name doesn't start with maybe",
      file: "convex/broken.ts",
      text: 'import { Option } from "effect";\n\nexport const broken = Option.some(1);\n',
      says: ["start its name with maybe, as in maybeBroken.  maybe-prefix", "convex/broken.ts:3:14", "✗ type-aware rules failed"],
    },
    {
      name: "a function that isn't formatted",
      file: "convex/broken.ts",
      text: "export const broken = [1,2]\n",
      says: ["convex/broken.ts\n", "✗ bun fmt failed"],
    },
    {
      name: "a type error in a script, which the build's type check of convex/ never reads",
      file: "scripts/broken.ts",
      text: "export const broken: string = 1;\n",
      says: ["scripts/broken.ts(1,14): error TS2322", "✗ tsc exited"],
    },
    {
      name: "a failing test",
      file: "test/broken.test.ts",
      text: 'import { expect, test } from "bun:test";\n\ntest("fails", () => {\n  expect(1).toBe(2);\n});\n',
      says: ["(fail) fails", "✗ bun test exited 1"],
    },
  ];
  mistakes.forEach(({ name, file, text, says }, index) => {
    test.concurrent(
      `fails on ${name}`,
      async () => {
        const backend = await newBackend(`mistake-${index}`);
        mkdirSync(join(backend, file, ".."), { recursive: true });
        writeFileSync(join(backend, file), text);
        const { exitCode, output } = await audit(backend);
        for (const each of says) expect(output).toContain(each);
        expect(output).toEndWith("✗ jive-library cicd audit exited 1\n");
        expect(exitCode).toBe(1);
      },
      TIMEOUT_MS,
    );
  });

  const convexScanMistakes: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly text: string;
    readonly says: ReadonlyArray<string>;
  }> = [
    {
      name: "an unindexed Convex full-table scan",
      file: "convex/scan.ts",
      text: 'import { Option } from "effect";\nimport { query } from "./_generated/server";\n\nexport const scan = query({\n  args: {},\n  handler: async (ctx) => Option.isSome(Option.fromNullOr(await ctx.db.query("deploys").first())),\n});\n',
      says: ["convex/scan.ts:6:", "Full-table scan is banned", "no-convex-full-table-scan"],
    },
    {
      name: "an unbounded Convex .collect() read",
      file: "convex/unbounded.ts",
      text: 'import { query } from "./_generated/server";\n\nexport const all = query({\n  args: {},\n  handler: async (ctx) => await ctx.db.query("deploys").withIndex("by_creation_time").collect(),\n});\n',
      says: ["convex/unbounded.ts:5:", "Unbounded Convex read is banned", "no-convex-unbounded-read"],
    },
  ];
  convexScanMistakes.forEach(({ name, file, text, says }, index) => {
    test.concurrent(
      `fails on ${name}`,
      async () => {
        const backend = await newBackend(`convex-scan-${index}`);
        mkdirSync(join(backend, file, ".."), { recursive: true });
        writeFileSync(join(backend, file), text);
        const { exitCode, output } = await audit(backend);
        for (const each of says) expect(output).toContain(each);
        expect(exitCode).toBe(1);
      },
      TIMEOUT_MS,
    );
  });
});

describe("lint-scans", () => {
  test.concurrent(
    "passes a clean Convex package and fails on an unindexed scan",
    async () => {
      const clean = await newBackend("lint-scans-clean");
      const ok = await run([process.execPath, CLI, "lint-scans"], clean);
      expect({ exitCode: ok.exitCode, output: ok.exitCode === 0 ? "" : ok.output }).toEqual({ exitCode: 0, output: "" });
      expect(ok.output).toContain("0 Convex query scan problem(s)");

      const dirty = await newBackend("lint-scans-dirty");
      writeFileSync(
        join(dirty, "convex/scan.ts"),
        'import { Option } from "effect";\nimport { query } from "./_generated/server";\n\nexport const scan = query({\n  args: {},\n  handler: async (ctx) => Option.isSome(Option.fromNullOr(await ctx.db.query("deploys").first())),\n});\n',
      );
      const bad = await run([process.execPath, CLI, "lint-scans"], dirty);
      expect(bad.exitCode).toBe(1);
      expect(bad.output).toContain("convex/scan.ts:6:");
      expect(bad.output).toContain("no-convex-full-table-scan");
    },
    TIMEOUT_MS,
  );
});

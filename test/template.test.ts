import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Formatter, Option, Record, Schema } from "effect";
import { PublishedAbstractManifest, buildTemplate, renderTemplate, verifyTemplateSource, type TemplateFile } from "jive-abstract-abstraction";
import { BuildPlan, CI_TELEMETRY_DISABLED_ENV, PACKAGE_SCHEMA_FILE, UnifiedDeployPlan, currentEnvironment, type PipelineContext } from "jive-abstract-library";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import rootPackageJson from "../package.json";
import { computeBuildPlan, selectDeployEnvironments } from "../src/internal/commands/cicd/plan-helpers";
import { PackageJsonSchema } from "../src/internal/public/manifest";
import samplePackageJson from "../src/template/package.json";

const TIMEOUT_MS = 180_000;
const REPO_ROOT = resolve(import.meta.dir, "..");
const TEMPLATE_DIR = resolve(REPO_ROOT, "src/template");
const CLI = join(REPO_ROOT, "src/entrypoints/jive-backend-convex.ts");
const ABSTRACT = rootPackageJson.name;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "backend-convex-template-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const cleanEnvironment: Readonly<Record<string, string>> = {
  ...Record.filter(currentEnvironment(), (_, name) => !name.startsWith("CONVEX_") && !name.startsWith("JIVE_") && name !== "GITHUB_ACTIONS"),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
};

const MAIN_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "my-convex-backend" },
  sourceBranch: "main",
  sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  event: { type: "COMMIT" },
};

const PR_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "my-convex-backend" },
  sourceBranch: "feat/demo",
  sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  event: { type: "PULL_REQUEST", id: "8", destinationBranch: "main" },
};

function readTemplateFiles(dir: string): ReadonlyArray<TemplateFile> {
  const files: Array<TemplateFile> = [];
  const walk = (current: string): void => {
    for (const child of [...readdirSync(current)].sort()) {
      const fullPath = resolve(current, child);
      if (statSync(fullPath).isDirectory()) {
        walk(fullPath);
      } else {
        files.push({
          path: relative(dir, fullPath).split(sep).join("/"),
          contents: readFileSync(fullPath, "utf8"),
        });
      }
    }
  };
  walk(dir);
  return files;
}

async function runCommand(
  command: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([...command], {
    cwd,
    env: { ...cleanEnvironment, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

function linkBackendNodeModules(backendDir: string): void {
  const nodeModulesDir = join(backendDir, "node_modules");
  mkdirSync(nodeModulesDir, { recursive: true });
  const installed = join(REPO_ROOT, "node_modules");
  for (const entry of readdirSync(installed).filter((each) => each !== ABSTRACT)) {
    symlinkSync(join(installed, entry), join(nodeModulesDir, entry));
  }
  symlinkSync(REPO_ROOT, join(nodeModulesDir, ABSTRACT));
}

describe("jive-abstract-backend-convex starter template", () => {
  test("sample package.json conforms to PackageJsonSchema and computes valid build/deploy plans", () => {
    const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(samplePackageJson);
    const buildPlan = computeBuildPlan({ packageJson: decoded, maybeContext: Option.none() });
    expect(buildPlan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    expect(selectDeployEnvironments(decoded, MAIN_CONTEXT)).toEqual(["Production"]);
    expect(selectDeployEnvironments(decoded, PR_CONTEXT)).toEqual(["Preview"]);
  });

  test("passes jive-abstract-abstraction template-integrity verification", async () => {
    const verified = await Effect.runPromise(
      verifyTemplateSource({ rootDir: REPO_ROOT, abstract: rootPackageJson.jive.abstract }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    expect(verified.fileCount).toBeGreaterThanOrEqual(17);
  });

  test(
    "builds into EJS templates, renders cleanly, and passes jive-backend-convex build, plan, and audit hooks",
    async () => {
      const buildSandbox = join(scratch, "build-sandbox");
      cpSync(TEMPLATE_DIR, join(buildSandbox, "src", "template"), { recursive: true });
      mkdirSync(join(buildSandbox, "dist", "base"), { recursive: true });
      writeFileSync(
        join(buildSandbox, "dist", "base", "package.json"),
        `${Formatter.formatJson({ name: rootPackageJson.name, version: rootPackageJson.version, files: ["dist"], jive: {} }, { space: 2 })}\n`,
      );

      const built = await Effect.runPromise(
        buildTemplate({ rootDir: buildSandbox, abstract: rootPackageJson.jive.abstract }, Option.none()).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(built.skipped).toBe(false);
      expect(built.fileCount).toBeGreaterThanOrEqual(17);

      const builtTemplateDir = join(buildSandbox, "dist", "base", "template");
      for (const expected of [
        "package.json.ejs",
        "convex.json.ejs",
        "tsconfig.json.ejs",
        "renovate.json.ejs",
        ".github/workflows/pipeline.yml.ejs",
        "README.md.ejs",
        ".gitignore.ejs",
        "convex/tsconfig.json.ejs",
        "convex/schema.ts.ejs",
        "convex/deploys.ts.ejs",
        "convex/http.ts.ejs",
        "test/deploys.test.ts.ejs",
      ]) {
        expect(existsSync(join(builtTemplateDir, expected))).toBe(true);
      }

      const builtManifestText = readFileSync(join(buildSandbox, "dist", "base", "package.json"), "utf8");
      const builtManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PublishedAbstractManifest))(builtManifestText);
      expect(builtManifest.jive.abstract).toEqual(rootPackageJson.jive.abstract);
      expect(builtManifestText).toContain('"template"');

      const encodedPackageJson = readFileSync(join(builtTemplateDir, "package.json.ejs"), "utf8");
      expect(encodedPackageJson).toContain('"name": "<%= packageName %>"');
      expect(encodedPackageJson).toContain('"project": "<%= packageName %>"');
      expect(encodedPackageJson).toContain('"clientPackageName": "<%= packageName %>-client"');

      const rendered = await Effect.runPromise(
        renderTemplate({
          files: readTemplateFiles(builtTemplateDir),
          inputs: { packageName: "my-convex-backend" },
        }),
      );

      const renderedDir = join(scratch, "rendered-backend");
      mkdirSync(renderedDir, { recursive: true });
      for (const file of rendered) {
        const targetPath = join(renderedDir, file.path);
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, file.contents);
      }

      const renderedManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(readFileSync(join(renderedDir, "package.json"), "utf8"));
      expect(renderedManifest.name).toBe("my-convex-backend");
      expect(renderedManifest.jive["backend-convex"].project).toBe("my-convex-backend");
      expect(renderedManifest.jive["backend-convex"].clientPackageName).toBe("my-convex-backend-client");

      linkBackendNodeModules(renderedDir);
      expect((await runCommand(["git", "init", "--quiet", "."], renderedDir)).exitCode).toBe(0);

      const buildPlanRes = await runCommand([process.execPath, CLI, "cicd", "build-plan"], renderedDir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(buildPlanRes.exitCode, buildPlanRes.stderr).toBe(0);
      expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan))(buildPlanRes.stdout)).toEqual({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
      });

      const deployPlanRes = await runCommand([process.execPath, CLI, "cicd", "deploy-plan"], renderedDir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(deployPlanRes.exitCode, deployPlanRes.stderr).toBe(0);
      const deployPlan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan))(deployPlanRes.stdout);
      expect(deployPlan.tasks).toHaveLength(1);
      const maybeDeployTask = Option.fromUndefinedOr(deployPlan.tasks[0]);
      expect(Option.map(maybeDeployTask, ({ environment }) => environment)).toEqual(Option.some("Production"));

      const buildRes = await runCommand([process.execPath, CLI, "cicd", "build"], renderedDir);
      expect(buildRes.exitCode, `${buildRes.stdout}\n${buildRes.stderr}`).toBe(0);
      expect(existsSync(join(renderedDir, PACKAGE_SCHEMA_FILE))).toBe(true);

      expect((await runCommand(["git", "add", "--all"], renderedDir)).exitCode).toBe(0);
      const auditRes = await runCommand([process.execPath, CLI, "cicd", "audit", "--all"], renderedDir);
      const auditOutput = `${auditRes.stdout}\n${auditRes.stderr}`;
      expect(auditRes.exitCode, auditOutput).toBe(0);
      expect(auditOutput).toContain("0 Convex query scan problem(s)");
    },
    TIMEOUT_MS,
  );
});

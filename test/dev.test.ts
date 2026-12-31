import { expect, test } from "bun:test";
import { currentEnvironment, renderPackageSchema } from "jive-abstract-library";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PackageJsonSchema } from "../src/internal/public/manifest";

const CLI = resolve(import.meta.dir, "../src/entrypoints/jive-backend-convex.ts");

test("dev keeps package.schema.json current in a backend, which has no src folder", async () => {
  const backend = realpathSync(mkdtempSync(join(tmpdir(), "backend-convex-dev-")));
  const manifest = join(backend, "package.json");
  const schema = join(backend, "package.schema.json");
  copyFileSync(join(import.meta.dir, "fixture/package.json"), manifest);
  const dev = Bun.spawn([process.execPath, CLI, "dev"], { cwd: backend, env: currentEnvironment(), stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  try {
    while (!existsSync(schema)) await Bun.sleep(50);
    rmSync(schema);
    // The watch starts just after the first write, so the change is repeated until it is seen.
    const text = readFileSync(manifest, "utf8");
    while (!existsSync(schema)) {
      writeFileSync(manifest, text);
      await Bun.sleep(500);
    }
    const rendered = readFileSync(schema, "utf8");
    expect(rendered).toBe(renderPackageSchema(PackageJsonSchema));
  } finally {
    dev.kill();
    await dev.exited;
    rmSync(backend, { recursive: true, force: true });
  }
  expect(await new Response(dev.stderr).text()).toContain(`Watching ${backend} (package.json)`);
}, 60_000);

import { Array as Arr, Option, Schema } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decodeFakeJiveState, encodeFakeJiveState, type FakeJiveState } from "./fake-jive";
import { CommandCall, CommandResult, FAKES_URL_VARIABLE } from "./fakes/contract";

/**
 * Runs one hook of this abstract's CLI from source, the way the pipeline does: its own process, in a package's folder,
 * with only the environment given. The process can reach nothing real. Its requests go to a server here that answers for
 * Convex, `bun` and `bunx` are fakes first on its PATH, and `jive` is a stateful fake for `domain-host`; all calls are
 * recorded in order.
 */

const CLI = resolve(import.meta.dir, "../src/entrypoints/jive-backend-convex.ts");
const FAKE_FETCH = resolve(import.meta.dir, "fakes/fetch.ts");
const FAKE_COMMAND = resolve(import.meta.dir, "fakes/command.ts");
const FAKE_JIVE = resolve(import.meta.dir, "fake-jive.ts");

export interface Reply {
  readonly status: number;
  readonly body: string;
}

export interface HookInput {
  readonly hook: string;
  readonly environment: Readonly<Record<string, string>>;
  /** The package's files, by path. */
  readonly files: Readonly<Record<string, string>>;
  /** What Convex answers, by method and URL. Anything else is answered 500 naming the request. */
  readonly convex: Readonly<Record<string, Reply>>;
  /** What a command does, by text in its command line; the first match wins, and any other command succeeds silently. */
  readonly commands: ReadonlyArray<{ readonly matching: string; readonly result: CommandResult }>;
  /** Initial state of the organization's fake `domain-host` connector served through `jive` on PATH. */
  readonly domainHost: FakeJiveState;
}

export interface HookRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Each request and command, in order: `<METHOD> <url> (<authorization>) <body>`, or the command's argv and credentials. */
  readonly calls: ReadonlyArray<string>;
  /** Reads a file the hook left in the package. */
  readonly read: (path: string) => Promise<string>;
  /** Reads the final state and recorded calls of the fake `jive` / `domain-host` CLI. */
  readonly domainHost: () => FakeJiveState;
}

/** Runs the hook in a new package folder, which is deleted once `check` has looked at the outcome. */
export async function withHookRun(input: HookInput, check: (run: HookRun) => void | Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jive-backend-convex-hook-")));
  const packageDir = join(root, "package");
  const bin = join(root, "bin");
  const temporary = join(root, "tmp");
  const jiveStateFile = join(root, "jive-state.json");
  // Paths and times that differ on every run, by names that don't.
  const stable = (text: string) =>
    text
      .replaceAll(packageDir, "<package>")
      .replace(/[^\s"]*jive-npm-cache-\w+/g, "<cache>")
      .replace(/\b\d{13}\b/g, "<time>");

  const calls: Array<string> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const address = new URL(request.url);
      const text = await request.text();
      if (address.pathname === "/command") {
        const { argv, cwd, credentials } = Schema.decodeUnknownSync(CommandCall)(text);
        const place = cwd === packageDir ? "" : ` in ${cwd}`;
        calls.push(stable(`${JSON.stringify(argv)}${place} ${JSON.stringify(credentials)}`));
        const result = Option.match(
          Arr.findFirst(input.commands, ({ matching }) => argv.join(" ").includes(matching)),
          {
            onNone: () => ({ exitCode: 0, stdout: "", stderr: "" }),
            onSome: (command) => command.result,
          },
        );
        return new Response(Schema.encodeSync(CommandResult)(result));
      }
      const asked = `${request.method} ${address.searchParams.getAll("url").join()}`;
      const authorization = Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => "no authorization");
      calls.push(stable([`${asked} (${authorization})`, ...(text === "" ? [] : [text])].join(" ")));
      const reply = Option.getOrElse(Option.fromUndefinedOr(input.convex[asked]), () => ({ status: 500, body: `the test has no answer to ${asked}` }));
      return new Response(reply.body, { status: reply.status });
    },
  });

  try {
    for (const directory of [packageDir, bin, temporary]) mkdirSync(directory);
    await Promise.all(Object.entries(input.files).map(([path, text]) => Bun.write(join(packageDir, path), text)));
    writeFileSync(jiveStateFile, encodeFakeJiveState(input.domainHost));
    for (const command of ["bun", "bunx"]) {
      const path = join(bin, command);
      writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_COMMAND}" ${command} "$@"\n`);
      chmodSync(path, 0o755);
    }
    const jivePath = join(bin, "jive");
    writeFileSync(jivePath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_JIVE}" "$@"\n`);
    chmodSync(jivePath, 0o755);
    const hook = Bun.spawn([process.execPath, "--preload", FAKE_FETCH, CLI, "cicd", input.hook], {
      cwd: packageDir,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: root,
        TMPDIR: temporary,
        [FAKES_URL_VARIABLE]: server.url.origin,
        FAKE_JIVE_STATE: jiveStateFile,
        ...input.environment,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([hook.exited, new Response(hook.stdout).text(), new Response(hook.stderr).text()]);
    await check({
      exitCode,
      stdout: stable(stdout),
      stderr: stable(stderr),
      calls,
      read: (path) => Bun.file(join(packageDir, path)).text(),
      domainHost: () => decodeFakeJiveState(readFileSync(jiveStateFile, "utf8")),
    });
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

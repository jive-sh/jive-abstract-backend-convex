import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { readFileSync } from "node:fs";
import { DomainHostImpl } from "../domain-host/impl";
import { BackendModules, backendModules } from "../index";
import { JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";

const ORG = "jive-sh";
const CNAME_ID = "jive.sh/api/cname";
const TXT_ID = "jive.sh/_convex_domains.api/txt";
const CNAME_SPEC = { zone: "jive.sh", name: "api", type: "CNAME", values: ["convex.domains"] };
const TXT_SPEC = { zone: "jive.sh", name: "_convex_domains.api", type: "TXT", values: ["happy-otter-123"] };
const READY_CNAME = { status: "ready", resource: { id: CNAME_ID, ...CNAME_SPEC, ttlSeconds: 300 } };
const READY_TXT = { status: "ready", resource: { id: TXT_ID, ...TXT_SPEC, ttlSeconds: JSON.parse("null") } };
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const calls = [
  { target: "domain-host.zone", action: "get", input: { id: "jive.sh" }, answer: { status: "missing" } },
  { target: "domain-host.record-set", action: "get", input: { id: CNAME_ID }, answer: { status: "missing" } },
  { target: "domain-host.record-set", action: "create", input: { spec: CNAME_SPEC }, answer: READY_CNAME },
  { target: "domain-host.record-set", action: "update", input: { id: CNAME_ID, changes: { values: CNAME_SPEC.values } }, answer: READY_CNAME },
  { target: "domain-host.record-set", action: "get", input: { id: TXT_ID }, answer: { status: "missing" } },
  { target: "domain-host.record-set", action: "create", input: { spec: TXT_SPEC }, answer: READY_TXT },
  { target: "domain-host.record-set", action: "update", input: { id: TXT_ID, changes: { values: TXT_SPEC.values } }, answer: READY_TXT },
];

function* exerciseDomainHost(): EffectGen<void, string, BackendModules.DomainHost> {
  const dns = yield* backendModules.DomainHost;
  yield* dns.getZone(ORG, "jive.sh");
  yield* dns.getRecordSet(ORG, CNAME_ID);
  yield* dns.createRecordSet(ORG, CNAME_SPEC);
  yield* dns.updateRecordSet(ORG, { id: CNAME_ID, values: CNAME_SPEC.values });
  yield* dns.getRecordSet(ORG, TXT_ID);
  yield* dns.createRecordSet(ORG, TXT_SPEC);
  yield* dns.updateRecordSet(ORG, { id: TXT_ID, values: TXT_SPEC.values });
}

describe("JiveCliImpl", () => {
  test.each([
    { command: "/usr/local/bin/jive", maybeJive: Option.some("/usr/local/bin/jive"), prefix: [] },
    { command: "bun", maybeJive: Option.none(), prefix: ["x", "@jive-sh/jive"] },
  ])("passes exact generated DNS arguments and JSON through $command", async ({ command, maybeJive, prefix }) => {
    const spawned: Array<SpawnProcessInput> = [];
    const inputs: Array<unknown> = [];
    const platform = OSPlatformImpl.mockLayer({
      *findExecutable(): EffectGen<Option.Option<string>> {
        return maybeJive;
      },
      *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
        spawned.push(input);
        if (input.args.includes("--version")) return { exitCode: 0, stdout: "0.42.1\n", stderr: "" };
        const { answer } = Option.getOrThrow(Arr.get(calls, inputs.length));
        const source = Option.getOrThrow(Arr.last(input.args));
        inputs.push(decodeJson(readFileSync(source.slice(1), "utf8")));
        return { exitCode: 0, stdout: JSON.stringify(answer), stderr: "" };
      },
    });
    const layer = pipe(DomainHostImpl.Layer, Layer.provide(JiveCliImpl.Layer), Layer.provide(platform), Layer.provide(BunFileSystem.layer));
    await Effect.runPromise(pipe(effunct(exerciseDomainHost)(), Effect.provide(layer)));

    const maybeTimeoutMs = Option.some(JIVE_CLI_TIMEOUT_MS);
    const inputFile = expect.stringMatching(/^@.+[/\\]input\.json$/);
    expect(spawned.map(({ command, args, maybeTimeoutMs }) => ({ command, args, maybeTimeoutMs }))).toEqual([
      ...(Option.isNone(maybeJive) ? [{ command, args: [...prefix, "--version"], maybeTimeoutMs }] : []),
      ...calls.map(({ target, action }) => ({ command, args: [...prefix, "org", ORG, "on", target, action, "--input", inputFile], maybeTimeoutMs })),
    ]);
    expect(inputs).toEqual(calls.map(({ input }) => input));
  });

  test("fails with stderr on non-zero exit and fails clearly on non-JSON stdout", async () => {
    const runWith = (reply: ProcessResult) => {
      const platform = OSPlatformImpl.mockLayer({
        *findExecutable(): EffectGen<Option.Option<string>> {
          return Option.some("/usr/local/bin/jive");
        },
        *spawnProcess(): EffectGen<ProcessResult, string> {
          return reply;
        },
      });
      const layer = pipe(JiveCliImpl.Layer, Layer.provide(platform), Layer.provide(BunFileSystem.layer));
      return Effect.runPromise(
        pipe(
          Effect.result(
            effunct(function* () {
              return yield* (yield* backendModules.JiveCli).on({
                organization: ORG,
                resource: "domain-host.record-set",
                action: "get",
                input: { id: CNAME_ID },
              });
            })(),
          ),
          Effect.provide(layer),
        ),
      );
    };

    expect(await runWith({ exitCode: 1, stdout: "", stderr: 'Error: no grant of "read"\n' })).toEqual(
      Result.fail('jive org jive-sh on domain-host.record-set get exited with code 1: Error: no grant of "read"'),
    );
    expect(await runWith({ exitCode: 0, stdout: "not json", stderr: "" })).toEqual(
      Result.fail("jive org jive-sh on domain-host.record-set get printed something other than JSON on stdout: not json"),
    );
  });
});

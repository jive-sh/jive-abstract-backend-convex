import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { CommandCall, CommandResult, FAKES_URL_VARIABLE } from "./contract";

/** Stands in for `bun` and `bunx` on a hook's PATH: reports how it was run to the test's server and does what that answers. */
const fakes = Option.getOrThrow(Option.fromUndefinedOr(process.env[FAKES_URL_VARIABLE]));
const variables = Record.getSomes(Record.map(process.env, (value) => Option.fromUndefinedOr(value)));

const reply = await fetch(`${fakes}/command`, {
  method: "POST",
  body: Schema.encodeSync(CommandCall)({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    credentials: Record.filter(variables, (_, name) => name.startsWith("CONVEX_")),
  }),
});
const result = Schema.decodeUnknownSync(CommandResult)(await reply.text());
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;

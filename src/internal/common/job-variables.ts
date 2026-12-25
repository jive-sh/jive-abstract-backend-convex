import { Option, Record, String as Str } from "effect";

/** The environment variables a hook's job has, by name. */
export type JobVariables = Readonly<Record<string, string>>;

/** Reads a process's environment. An empty variable is one the job does not have: no credential or secret is empty. */
export function jobVariables(environment: NodeJS.ProcessEnv): JobVariables {
  return Record.getSomes(Record.map(environment, (value) => Option.filter(Option.fromUndefinedOr(value), Str.isNonEmpty)));
}

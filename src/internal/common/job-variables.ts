import { Record, String as Str } from "effect";

/** The environment variables a hook's job has, by name. */
export type JobVariables = Readonly<Record<string, string>>;

/** Leaves out each empty variable of a process's environment: it is one the job does not have, as no credential or secret is empty. */
export const jobVariables = (environment: Readonly<Record<string, string>>): JobVariables => Record.filter(environment, Str.isNonEmpty);

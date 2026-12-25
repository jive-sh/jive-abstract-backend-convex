import { FAKES_URL_VARIABLE } from "./contract";
import * as Option from "effect/Option";

/** Preloaded into the hook a test runs: each request goes to the test's own server, which records and answers it. */
const fakes = Option.getOrThrow(Option.fromUndefinedOr(process.env[FAKES_URL_VARIABLE]));
const realFetch = globalThis.fetch;

globalThis.fetch = Object.assign(
  (...[input, ...init]: Parameters<typeof fetch>) => realFetch(`${fakes}/request?url=${encodeURIComponent(String(input))}`, ...init),
  { preconnect: realFetch.preconnect },
);

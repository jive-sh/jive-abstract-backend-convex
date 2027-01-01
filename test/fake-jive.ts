import { Array as Arr, Option, Record, Schema } from "effect";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Jive's command line as a deploy job runs it, `jive org <organization> on <resource> <action> --input @<file>`,
 * standing in for the organization's server and its `domain-host` connector: it keeps DNS zones and record sets
 * in the JSON file `FAKE_JIVE_STATE` names, records each call there, and answers as the connector does.
 */

const FakeZone = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  nameServers: Schema.Array(Schema.String),
});
const FakeDnsRecordSet = Schema.Struct({
  id: Schema.String,
  zone: Schema.String,
  name: Schema.String,
  type: Schema.String,
  values: Schema.Array(Schema.String),
  ttlSeconds: Schema.OptionFromNullOr(Schema.Number),
});
export const FakeJiveState = Schema.Struct({
  zones: Schema.Array(FakeZone),
  recordSets: Schema.Array(FakeDnsRecordSet),
  /** The actions refused (keyed by `<resource>:<action>:<id>`, `<resource>:<action>`, or `<action>`), each with stderr text. */
  refusals: Schema.Record(Schema.String, Schema.String),
  calls: Schema.Array(Schema.Struct({ args: Schema.Array(Schema.String), input: Schema.Unknown })),
});
export type FakeJiveState = typeof FakeJiveState.Type;
export const EMPTY_DOMAIN_HOST: FakeJiveState = {
  zones: [],
  recordSets: [],
  refusals: {},
  calls: [],
};
export const decodeFakeJiveState = Schema.decodeUnknownSync(Schema.fromJsonString(FakeJiveState));
export const encodeFakeJiveState = Schema.encodeSync(Schema.fromJsonString(FakeJiveState));

const decodeArguments = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.Literal("org"),
    Schema.String,
    Schema.Literal("on"),
    Schema.Literals(["domain-host.zone", "domain-host.record-set"]),
    Schema.String,
    Schema.Literal("--input"),
    Schema.String,
  ]),
);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeIdInput = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeRecordSetCreate = Schema.decodeUnknownSync(
  Schema.Struct({ spec: Schema.Struct({ zone: Schema.String, name: Schema.String, type: Schema.String, values: Schema.Array(Schema.String) }) }),
);
const decodeRecordSetUpdate = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, changes: Schema.Struct({ values: Schema.Array(Schema.String) }) }));
const encodeDnsRecordSet = Schema.encodeSync(FakeDnsRecordSet);

const targetIdOf = (input: unknown): Option.Option<string> =>
  Option.orElse(
    Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(input), ({ id }) => id),
    () =>
      Option.map(
        Schema.decodeUnknownOption(Schema.Struct({ spec: Schema.Struct({ zone: Schema.String, name: Schema.String, type: Schema.String }) }))(input),
        ({ spec }) => `${spec.zone.toLowerCase()}/${spec.name.toLowerCase()}/${spec.type.toLowerCase()}`,
      ),
  );

function main(): number {
  const stateFile = Option.getOrThrow(Option.fromUndefinedOr(process.env["FAKE_JIVE_STATE"]));
  const state = decodeFakeJiveState(readFileSync(stateFile, "utf8"));
  const args = process.argv.slice(2);
  const maybeArguments = decodeArguments(args);
  if (Option.isNone(maybeArguments)) {
    process.stderr.write(`fake jive: unexpected arguments ${JSON.stringify(args)}\n`);
    return 2;
  }
  const [, , , resource, action, , inputSource] = maybeArguments.value;
  const input = decodeJson(readFileSync(inputSource.replace(/^@/, ""), "utf8"));
  const save = (next: FakeJiveState) => writeFileSync(stateFile, encodeFakeJiveState({ ...next, calls: [...state.calls, { args, input }] }));
  const refuse = (reason: string) => {
    save(state);
    process.stderr.write(`${reason}\n`);
    return 1;
  };
  const answer = (value: unknown, next: FakeJiveState = state) => {
    save(next);
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return 0;
  };
  const maybeTargetId = targetIdOf(input);
  const maybeRefusal = Option.orElse(
    Option.flatMap(maybeTargetId, (id) => Record.get(state.refusals, `${resource}:${action}:${id}`)),
    () => Option.orElse(Record.get(state.refusals, `${resource}:${action}`), () => Record.get(state.refusals, action)),
  );
  if (Option.isSome(maybeRefusal)) return refuse(maybeRefusal.value);

  if (resource === "domain-host.zone") {
    if (action !== "get") return refuse(`fake jive: no action ${resource} ${action}`);
    const { id } = decodeIdInput(input);
    const maybeZone = Arr.findFirst(state.zones, (zone) => zone.name.toLowerCase() === id.toLowerCase());
    return Option.match(maybeZone, {
      onNone: () => answer({ status: "missing" }),
      onSome: (zone) => answer({ status: "found", resource: zone }),
    });
  }

  switch (action) {
    case "get": {
      const { id } = decodeIdInput(input);
      const normalizedId = id.toLowerCase();
      const maybeExisting = Arr.findFirst(state.recordSets, (recordSet) => recordSet.id.toLowerCase() === normalizedId);
      return Option.match(maybeExisting, {
        onNone: () => answer({ status: "missing" }),
        onSome: (recordSet) => answer({ status: "found", resource: encodeDnsRecordSet(recordSet) }),
      });
    }
    case "create": {
      const { spec } = decodeRecordSetCreate(input);
      const normalizedZone = spec.zone.toLowerCase();
      const normalizedName = spec.name.toLowerCase();
      const normalizedType = spec.type.toUpperCase();
      const id = `${normalizedZone}/${normalizedName}/${normalizedType.toLowerCase()}`;
      const existingAtHost = state.recordSets.filter(
        (recordSet) => recordSet.zone.toLowerCase() === normalizedZone && recordSet.name.toLowerCase() === normalizedName,
      );
      const maybeSame = Arr.findFirst(existingAtHost, (recordSet) => recordSet.type.toUpperCase() === normalizedType);
      if (Option.isSome(maybeSame)) {
        return refuse(`Record set "${id}" already exists in zone "${spec.zone}"`);
      }
      if (normalizedType === "CNAME") {
        const maybeConflict = Arr.findFirst(existingAtHost, (recordSet) => {
          const type = recordSet.type.toUpperCase();
          return type === "CNAME" || type === "A" || type === "AAAA" || type === "TXT";
        });
        if (Option.isSome(maybeConflict)) {
          return refuse(
            `Conflicting ${maybeConflict.value.type} record set already exists at "${spec.name}" in zone "${spec.zone}" (${maybeConflict.value.id})`,
          );
        }
      }
      if (normalizedType === "TXT") {
        const maybeConflict = Arr.findFirst(existingAtHost, (recordSet) => recordSet.type.toUpperCase() === "CNAME");
        if (Option.isSome(maybeConflict)) {
          return refuse(
            `Conflicting ${maybeConflict.value.type} record set already exists at "${spec.name}" in zone "${spec.zone}" (${maybeConflict.value.id})`,
          );
        }
      }
      const created: (typeof FakeDnsRecordSet)["Type"] = {
        id,
        zone: spec.zone,
        name: spec.name,
        type: normalizedType,
        values: spec.values,
        ttlSeconds: Option.none(),
      };
      return answer({ status: "ready", resource: encodeDnsRecordSet(created) }, { ...state, recordSets: [...state.recordSets, created] });
    }
    case "update": {
      const { id, changes } = decodeRecordSetUpdate(input);
      const normalizedId = id.toLowerCase();
      const maybeExisting = Arr.findFirst(state.recordSets, (recordSet) => recordSet.id.toLowerCase() === normalizedId);
      if (Option.isNone(maybeExisting)) return answer({ status: "missing" });
      const updated: (typeof FakeDnsRecordSet)["Type"] = { ...maybeExisting.value, values: changes.values };
      const recordSets = state.recordSets.map((recordSet) => (recordSet.id.toLowerCase() === normalizedId ? updated : recordSet));
      return answer({ status: "ready", resource: encodeDnsRecordSet(updated) }, { ...state, recordSets });
    }
    default:
      return refuse(`fake jive: no action ${resource} ${action}`);
  }
}

if (import.meta.main) process.exit(main());

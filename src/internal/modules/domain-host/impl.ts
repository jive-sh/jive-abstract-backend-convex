import { Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { backendModules } from "../index";
import type { DnsRecordSet, DnsZone, IDomainHost } from "./interface";

/** The resources every action here targets, as `jive org <organization> on` names them. */
export const ZONE_RESOURCE = "domain-host.zone";
export const RECORD_SET_RESOURCE = "domain-host.record-set";

/** Formats a canonical lowercase `domain-host.recordSet` ID: `<zone>/<relativeName>/<type>`. */
export function recordSetId(input: { readonly zone: string; readonly name: string; readonly type: string }): string {
  const zone = input.zone.trim().toLowerCase().replace(/\.+$/, "");
  const name = input.name.trim().toLowerCase().replace(/\.+$/, "");
  const type = input.type.trim().toLowerCase();
  return `${zone}/${name}/${type}`;
}

const formatIssue = SchemaIssue.makeFormatterDefault();

const Missing = Schema.Struct({ status: Schema.Literal("missing") });
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });

const ZoneWire = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  nameServers: Schema.Array(Schema.String),
});
const FoundZone = Schema.Union([Schema.Struct({ status: Schema.Literal("found"), resource: ZoneWire }), Missing]);

const RecordSetWire = Schema.Struct({
  id: Schema.String,
  zone: Schema.String,
  name: Schema.String,
  type: Schema.String,
  values: Schema.Array(Schema.String),
  ttlSeconds: Schema.OptionFromNullOr(Schema.Number),
});
const FoundRecordSet = Schema.Union([Schema.Struct({ status: Schema.Literal("found"), resource: RecordSetWire }), Missing]);
const CreatedRecordSet = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), resource: RecordSetWire }), Refused]);
const UpdatedRecordSet = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), resource: RecordSetWire }), Missing, Refused]);

const toDnsRecordSet = (recordSet: Schema.Schema.Type<typeof RecordSetWire>): DnsRecordSet => ({
  id: recordSet.id,
  zone: recordSet.zone,
  name: recordSet.name,
  type: recordSet.type,
  values: recordSet.values,
  maybeTtlSeconds: recordSet.ttlSeconds,
});

export class DomainHostImpl extends implementing(backendModules.DomainHost).uses(backendModules.JiveCli) implements IDomainHost {
  *getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string> {
    const answer = yield* this.act({
      organization,
      resource: ZONE_RESOURCE,
      action: "get",
      input: { id: zone },
      schema: FoundZone,
      onCliError: (error) =>
        `Cannot read DNS zone "${zone}" in ${organization}'s domain-host (${ZONE_RESOURCE} get requires the "read" permission on "${zone}"): ${error}`,
    });
    if (answer.status === "missing") return Option.none();
    return Option.some(answer.resource);
  }

  *getRecordSet(organization: string, id: string): EffectGen<Option.Option<DnsRecordSet>, string> {
    const answer = yield* this.act({
      organization,
      resource: RECORD_SET_RESOURCE,
      action: "get",
      input: { id },
      schema: FoundRecordSet,
      onCliError: (error) =>
        `Cannot read DNS record set "${id}" in ${organization}'s domain-host (${RECORD_SET_RESOURCE} get requires the "read" permission on "${id}"): ${error}`,
    });
    if (answer.status === "missing") return Option.none();
    return Option.some(toDnsRecordSet(answer.resource));
  }

  *createRecordSet(
    organization: string,
    spec: { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> },
  ): EffectGen<DnsRecordSet, string> {
    const targetId = recordSetId(spec);
    const answer = yield* this.act({
      organization,
      resource: RECORD_SET_RESOURCE,
      action: "create",
      input: { spec },
      schema: CreatedRecordSet,
      onCliError: (error) =>
        `Cannot create DNS ${spec.type} record set "${targetId}" -> [${spec.values.join(", ")}] (${RECORD_SET_RESOURCE} create requires the "write" permission on "${targetId}"): ${error}`,
    });
    if (answer.status === "refused") {
      return yield* Effect.fail(
        `Cannot create DNS ${spec.type} record set "${targetId}" -> [${spec.values.join(", ")}] (${RECORD_SET_RESOURCE} create refused): ${answer.reason}`,
      );
    }
    return toDnsRecordSet(answer.resource);
  }

  *updateRecordSet(organization: string, input: { readonly id: string; readonly values: ReadonlyArray<string> }): EffectGen<DnsRecordSet, string> {
    const answer = yield* this.act({
      organization,
      resource: RECORD_SET_RESOURCE,
      action: "update",
      input: { id: input.id, changes: { values: input.values } },
      schema: UpdatedRecordSet,
      onCliError: (error) =>
        `Cannot update DNS record set "${input.id}" to [${input.values.join(", ")}] (${RECORD_SET_RESOURCE} update requires the "write" permission on "${input.id}"): ${error}`,
    });
    if (answer.status === "missing") return yield* Effect.fail(`DNS record set "${input.id}" no longer exists in ${organization}'s domain-host`);
    if (answer.status === "refused") {
      return yield* Effect.fail(
        `Cannot update DNS record set "${input.id}" to [${input.values.join(", ")}] (${RECORD_SET_RESOURCE} update refused): ${answer.reason}`,
      );
    }
    return toDnsRecordSet(answer.resource);
  }

  /** Runs one action on `domain-host` and decodes what it answered, failing on refusal or an unexpected shape. */
  private *act<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly organization: string;
    readonly resource: string;
    readonly action: string;
    readonly input: object;
    readonly schema: S;
    readonly onCliError: (error: string) => string;
  }): EffectGen<S["Type"], string> {
    const jiveCli = this.dependencies.JiveCli;
    const answer = yield* pipe(
      Effect.gen(function* () {
        return yield* jiveCli.on({
          organization: input.organization,
          resource: input.resource,
          action: input.action,
          input: input.input,
        });
      }),
      Effect.mapError(input.onCliError),
    );
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(answer),
      Effect.mapError((e) => `${input.resource} ${input.action} answered in a shape this abstract doesn't read: ${formatIssue(e.issue)}`),
    );
  }
}

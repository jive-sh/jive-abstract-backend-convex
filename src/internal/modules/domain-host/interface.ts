import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** A DNS zone served by an organization's `domain-host` connector. */
export interface DnsZone {
  readonly id: string;
  readonly name: string;
  readonly nameServers: ReadonlyArray<string>;
}

/** A hostname+type-scoped DNS record set inside a zone of an organization's `domain-host` connector. */
export interface DnsRecordSet {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly values: ReadonlyArray<string>;
  readonly maybeTtlSeconds: Option.Option<number>;
}

/**
 * The organization's `domain-host` resources (`domain-host.zone` and `domain-host.record-set`), invoked through
 * `jive org <organization> on ...` so deploy jobs reconcile custom-domain DNS CNAME and verification TXT record sets
 * under strictly hostname+type-scoped grants without holding DNS credentials.
 */
export interface IDomainHost {
  /** Looks up one DNS zone by name, returning none if the host does not hold that zone. Requires `read` on zone `<zone>`. */
  getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string>;
  /** Looks up one DNS record set by canonical id (`<zone>/<relativeName>/<type>`), returning none if absent. Requires `read` on `<id>`. */
  getRecordSet(organization: string, id: string): EffectGen<Option.Option<DnsRecordSet>, string>;
  /** Creates a DNS record set in `zone`. Requires `write` on `<zone>/<relativeName>/<type>` (lowercase). */
  createRecordSet(
    organization: string,
    spec: { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> },
  ): EffectGen<DnsRecordSet, string>;
  /** Updates an existing DNS record set's values. Requires `write` on `<id>`. */
  updateRecordSet(organization: string, input: { readonly id: string; readonly values: ReadonlyArray<string> }): EffectGen<DnsRecordSet, string>;
}

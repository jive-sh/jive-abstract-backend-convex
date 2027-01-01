import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { BackendModules, backendModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { DomainHostImpl, ZONE_RESOURCE, recordSetId } from "./impl";
import type { IDomainHost } from "./interface";

/** DomainHostImpl against a recording of Jive's command line for zone and record set actions. */

const ORG = "jive-sh";

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, BackendModules.DomainHost> {
        return yield* use(yield* backendModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

function refusingHost<A>(reason: string, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          return yield* Effect.fail(reason);
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, BackendModules.DomainHost> {
        return yield* use(yield* backendModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

const onZone = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: ZONE_RESOURCE,
  action,
  input,
});

const onRecordSet = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: "domain-host.record-set",
  action,
  input,
});

describe("recordSetId", () => {
  test("normalizes zone, relative name, and record type to lowercase without trailing dots", () => {
    expect(recordSetId({ zone: "Jive.SH.", name: "API.", type: "CNAME" })).toBe("jive.sh/api/cname");
    expect(recordSetId({ zone: "jive.sh", name: "@", type: "CNAME" })).toBe("jive.sh/@/cname");
    expect(recordSetId({ zone: "jive.sh", name: "_convex_domains.api", type: "TXT" })).toBe("jive.sh/_convex_domains.api/txt");
  });
});

describe("domain-host.zone", () => {
  test("getZone reads found and missing zones via domain-host.zone get", async () => {
    const zone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
    const found = await host([{ status: "found", resource: zone }], (dns) => dns.getZone(ORG, "jive.sh"));
    expect(found.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.some(zone) }));
    expect(found.asked).toEqual([onZone("get", { id: "jive.sh" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getZone(ORG, "api.jive.sh"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onZone("get", { id: "api.jive.sh" })]);
  });

  test("getZone fails clearly when refused, naming the required read permission", async () => {
    const { result } = await refusingHost('repository:1 has no grant of "read" on the zone "jive.sh"', (dns) => dns.getZone(ORG, "jive.sh"));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.zone get requires the "read" permission on "jive.sh"'),
      }),
    );
  });
});

describe("domain-host.record-set", () => {
  test("getRecordSet sends canonical id, handles found (automatic and explicit TTL) and missing, and names read permission on refusal", async () => {
    const cname = {
      id: "jive.sh/api/cname",
      zone: "jive.sh",
      name: "api",
      type: "CNAME",
      values: ["convex.domains"],
      ttlSeconds: JSON.parse("null"),
    };
    const foundCname = await host([{ status: "found", resource: cname }], (dns) => dns.getRecordSet(ORG, "jive.sh/api/cname"));
    expect(foundCname.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/api/cname",
          zone: "jive.sh",
          name: "api",
          type: "CNAME",
          values: ["convex.domains"],
          maybeTtlSeconds: Option.none(),
        }),
      }),
    );
    expect(foundCname.asked).toEqual([onRecordSet("get", { id: "jive.sh/api/cname" })]);

    const txt = {
      id: "jive.sh/_convex_domains.api/txt",
      zone: "jive.sh",
      name: "_convex_domains.api",
      type: "TXT",
      values: ["happy-otter-123"],
      ttlSeconds: 300,
    };
    const foundTxt = await host([{ status: "found", resource: txt }], (dns) => dns.getRecordSet(ORG, "jive.sh/_convex_domains.api/txt"));
    expect(foundTxt.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/_convex_domains.api/txt",
          zone: "jive.sh",
          name: "_convex_domains.api",
          type: "TXT",
          values: ["happy-otter-123"],
          maybeTtlSeconds: Option.some(300),
        }),
      }),
    );
    expect(foundTxt.asked).toEqual([onRecordSet("get", { id: "jive.sh/_convex_domains.api/txt" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getRecordSet(ORG, "jive.sh/api/cname"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onRecordSet("get", { id: "jive.sh/api/cname" })]);

    const refused = await refusingHost('has no grant of "read" on the recordSet "jive.sh/api/cname"', (dns) => dns.getRecordSet(ORG, "jive.sh/api/cname"));
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record-set get requires the "read" permission on "jive.sh/api/cname"'),
      }),
    );
  });

  test("createRecordSet sends spec, decodes the created record set, and names exact record-set scope on refusal or conflict", async () => {
    const cnameSpec = { zone: "jive.sh", name: "api", type: "CNAME", values: ["convex.domains"] };
    const createdCname = { id: "jive.sh/api/cname", ...cnameSpec, ttlSeconds: JSON.parse("null") };
    const { result, asked } = await host([{ status: "ready", resource: createdCname }], (dns) => dns.createRecordSet(ORG, cnameSpec));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { id: "jive.sh/api/cname", ...cnameSpec, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecordSet("create", { spec: cnameSpec })]);

    const txtSpec = { zone: "jive.sh", name: "_convex_domains.api", type: "TXT", values: ["happy-otter-123"] };
    const refusedPermission = await refusingHost('has no grant of "write" on the recordSet "jive.sh/_convex_domains.api/txt"', (dns) =>
      dns.createRecordSet(ORG, txtSpec),
    );
    expect(refusedPermission.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record-set create requires the "write" permission on "jive.sh/_convex_domains.api/txt"'),
      }),
    );

    const refusedByProvider = await host([{ status: "refused", reason: 'Conflicting A record exists at "api" in zone "jive.sh"' }], (dns) =>
      dns.createRecordSet(ORG, cnameSpec),
    );
    expect(refusedByProvider.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('Cannot create DNS CNAME record set "jive.sh/api/cname"'),
      }),
    );
    expect(refusedByProvider.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('Conflicting A record exists at "api" in zone "jive.sh"'),
      }),
    );
  });

  test("updateRecordSet sends id and changes.values, and fails clearly on missing, CLI refusal, or provider refusal", async () => {
    const base = { id: "jive.sh/_convex_domains.api/txt", zone: "jive.sh", name: "_convex_domains.api", type: "TXT", values: ["happy-otter-123"] };
    const { result, asked } = await host([{ status: "ready", resource: { ...base, ttlSeconds: JSON.parse("null") } }], (dns) =>
      dns.updateRecordSet(ORG, { id: base.id, values: ["happy-otter-123"] }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { ...base, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecordSet("update", { id: base.id, changes: { values: ["happy-otter-123"] } })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.updateRecordSet(ORG, { id: base.id, values: ["happy-otter-123"] }));
    expect(missing.result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(`DNS record set "${base.id}" no longer exists`) }),
    );

    const refusedCli = await refusingHost(`has no grant of "write" on the recordSet "${base.id}"`, (dns) =>
      dns.updateRecordSet(ORG, { id: base.id, values: ["happy-otter-123"] }),
    );
    expect(refusedCli.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining(`domain-host.record-set update requires the "write" permission on "${base.id}"`),
      }),
    );

    const refusedProvider = await host([{ status: "refused", reason: "DNS provider rejected TXT value" }], (dns) =>
      dns.updateRecordSet(ORG, { id: base.id, values: ["happy-otter-123"] }),
    );
    expect(refusedProvider.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining(`Cannot update DNS record set "${base.id}"`),
      }),
    );
    expect(refusedProvider.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining("DNS provider rejected TXT value"),
      }),
    );
  });

  test("fails when a connector answer does not match the expected schema", async () => {
    const { result } = await host([{ status: "bogus" }], (dns) => dns.getRecordSet(ORG, "jive.sh/api/cname"));
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("answered in a shape this abstract doesn't read") }));
  });
});

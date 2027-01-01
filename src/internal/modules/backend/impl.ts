import { Array as Arr, Effect, Option, Record, Redacted, Result, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { PREVIEW_ENVIRONMENT, currentEnvironment, isEnvironment, type PipelineContext } from "jive-abstract-library";
import { PREVIEW_LIFETIME_MINUTES, UNLIMITED_PREVIEW_LIFETIME_MINUTES } from "../../common/constants";
import { jobVariables } from "../../common/job-variables";
import {
  BACKEND_CONVEX_KEY,
  DEFAULT_PREVIEW_USAGE_LIMITS,
  DEPLOY_KEY_SECRET,
  TEAM_ACCESS_TOKEN_SECRET,
  type CustomDomain,
  type EnvironmentConfig,
  type PackageJson,
  type RequestDestination,
} from "../../public/manifest";
import { ConvexCredential } from "../convex-credential/interface";
import type { ConvexDeployment } from "../convex-management-api/interface";
import { recordSetId } from "../domain-host/impl";
import type { DnsZone } from "../domain-host/interface";
import { backendModules } from "../index";
import { deploymentTargetFor, describeTarget, type DeploymentTarget } from "./deployment-target";
import type { IBackend } from "./interface";

const DESTINATIONS: ReadonlyArray<RequestDestination> = ["convexCloud", "convexSite"];
/** Target host Convex expects custom-domain CNAME records to point at. */
export const CONVEX_CUSTOM_DOMAIN_CNAME_TARGET = "convex.domains";
/** Subdomain prefix Convex reads for custom-domain ownership verification TXT records. */
export const CONVEX_CUSTOM_DOMAIN_TXT_PREFIX = "_convex_domains";

/** Normalizes a DNS hostname for case-insensitive comparison without trailing dots. */
export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/** Normalizes a DNS TXT value for idempotency checks, stripping one optional pair of surrounding quotes. */
export function normalizeTxtValue(value: string): string {
  return value.trim().replace(/^"(.*)"$/, "$1");
}

/**
 * Relative DNS record name for `domain` inside `zone` (`"@"` when `domain` is the zone apex, otherwise the lowercase
 * prefix stripped of `.${normalizedZone}`).
 */
export function relativeDnsNameInZone(domain: string, zone: string): string {
  const normalizedZone = normalizeDnsName(zone);
  const normalizedDomain = normalizeDnsName(domain);
  if (normalizedDomain === "" || normalizedDomain === "@" || normalizedDomain === normalizedZone) return "@";
  if (normalizedDomain.endsWith(`.${normalizedZone}`)) return normalizedDomain.slice(0, -(normalizedZone.length + 1));
  return normalizedDomain;
}

/**
 * Candidate DNS zone names for `domain`, ordered most-specific first (e.g. `"api.example.com"` -> `["api.example.com", "example.com"]`),
 * stopping at 2-label parent zones. Walking suffixes via `domain-host.zone get` lets deploy jobs hold a least-privilege
 * grant scoped strictly to the target zone rather than a wildcard `*` zone-list grant.
 */
export function candidateZonesFor(domain: string): ReadonlyArray<string> {
  const labels = normalizeDnsName(domain)
    .split(".")
    .filter((label) => label.length > 0);
  const candidates: Array<string> = [];
  for (let start = 0; start <= labels.length - 2; start += 1) {
    candidates.push(labels.slice(start).join("."));
  }
  return candidates;
}

export class BackendImpl
  extends implementing(backendModules.Backend).uses(
    backendModules.Package,
    backendModules.ConvexCredential,
    backendModules.ConvexManagementApi,
    backendModules.ConvexDeploymentApi,
    backendModules.ConvexCli,
    backendModules.DomainHost,
    backendModules.EnvironmentVariables,
    backendModules.ClientPackage,
  )
  implements IBackend
{
  *url(input: { readonly environment: string; readonly context: PipelineContext }): EffectGen<string, string> {
    const packageJson = yield* this.dependencies.Package.load();
    const { deployment, config } = yield* this.resolveDeployment({ packageJson, ...input });
    const maybeSiteDomain = Arr.findFirst(config.customDomains, (domain) => domain.destination === "convexSite");
    if (Option.isSome(maybeSiteDomain)) return `https://${maybeSiteDomain.value.domain}`;
    return (yield* this.dependencies.ConvexDeploymentApi.getCanonicalUrls(deployment)).convexSite;
  }

  *deploy(input: { readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string> {
    const { environment, context } = input;
    const packageJson = yield* this.dependencies.Package.load();
    const backend = packageJson.jive[BACKEND_CONVEX_KEY];
    const clientPackage = this.dependencies.ClientPackage;

    yield* clientPackage.checkPublishable(packageJson);
    const clientPlan = yield* clientPackage.plan({ packageJson, environment, context });
    const credential = yield* this.dependencies.ConvexCredential.current();
    const { deployment, config } = yield* this.resolveDeployment({ packageJson, environment, context });
    const target = deploymentTargetFor(environment, context);
    if (target._tag === "Preview") yield* this.limitPreview({ deployment, previewIdentifier: target.previewIdentifier, config });

    yield* Effect.log(`Environment variables on ${deployment.name}:`);
    yield* this.dependencies.EnvironmentVariables.apply({ deployment, declared: config.environmentVariables, secrets: jobVariables(currentEnvironment()) });

    const maybeAfterDeploy = Option.map(backend.afterDeploy, (after) => after.function);
    yield* ConvexCredential.$match(credential, {
      TeamAccessToken: () => effunct(this.pushFunctionsWithMintedKey.bind(this))({ deployment, environment, context, maybeAfterDeploy }),
      DeployKey: ({ key }) => effunct(this.pushFunctions.bind(this))({ deployKey: key, environment, context, maybeAfterDeploy }),
    });
    yield* ConvexCredential.$match(credential, {
      TeamAccessToken: () =>
        effunct(this.applyCustomDomains.bind(this))({
          deployment,
          declared: config.customDomains,
          organization: context.repository.owner.toLowerCase(),
          isPreview: target._tag === "Preview",
        }),
      // The manifest allows no custom domains with a deploy key; listing the deployment's needs the Management API.
      DeployKey: () => Effect.log(`Custom domains: none declared, and ${DEPLOY_KEY_SECRET} cannot list any others; canonical URLs are left as they are`),
    });

    const urls = yield* this.dependencies.ConvexDeploymentApi.getCanonicalUrls(deployment);
    if (clientPlan.deploy) {
      yield* clientPackage.publish({ packageJson, environment, context, urls });
    } else {
      yield* Effect.log(`Not publishing the client: this environment's version is already on the registry, and callers keep using it`);
    }
    if (isEnvironment(environment, PREVIEW_ENVIRONMENT)) yield* clientPackage.tagPreviewBranch({ packageJson, environment, context });
    yield* Effect.log(`Deployed ${packageJson.name} to ${environment}: ${urls.convexCloud}`);
  }

  private *resolveDeployment(input: {
    readonly packageJson: PackageJson;
    readonly environment: string;
    readonly context: PipelineContext;
  }): EffectGen<{ readonly deployment: ConvexDeployment; readonly config: EnvironmentConfig }, string> {
    const backend = input.packageJson.jive[BACKEND_CONVEX_KEY];
    const maybeConfig = Record.get(backend.environments, input.environment);
    if (Option.isNone(maybeConfig)) {
      return yield* Effect.fail(`jive.${BACKEND_CONVEX_KEY}.environments has no entry for "${input.environment}"`);
    }
    const config = maybeConfig.value;
    const target = deploymentTargetFor(input.environment, input.context);
    const credential = yield* this.dependencies.ConvexCredential.current();
    if (credential._tag === "DeployKey") {
      return { deployment: yield* this.deployKeyDeployment({ credential, target, packageJson: input.packageJson, environment: input.environment }), config };
    }
    const management = this.dependencies.ConvexManagementApi;
    const project = yield* management.ensureProject({ team: backend.team, slug: backend.project });
    yield* Effect.log(`${input.environment} deploys to ${describeTarget(target)} of project "${project.slug}"`);
    const deployment = yield* management.ensureDeployment({ project, target, region: backend.region });
    return { deployment, config };
  }

  /**
   * The deployment a production deploy key names, which must be the one the manifest describes: in its team and
   * project, and referenced by the environment's name. A deploy key cannot create a project or deployment, or a
   * preview deployment per pull request, since only the Management API can.
   */
  private *deployKeyDeployment(input: {
    readonly credential: { readonly key: Redacted.Redacted<string>; readonly deploymentName: string };
    readonly target: DeploymentTarget;
    readonly packageJson: PackageJson;
    readonly environment: string;
  }): EffectGen<ConvexDeployment, string> {
    const { credential, target, packageJson, environment } = input;
    const backend = packageJson.jive[BACKEND_CONVEX_KEY];
    if (target._tag !== "Production") {
      return yield* Effect.fail(
        `${environment} deploys to a preview deployment per pull request, which only ${TEAM_ACCESS_TOKEN_SECRET} can create; ${DEPLOY_KEY_SECRET} names one existing deployment`,
      );
    }
    const named = yield* this.dependencies.ConvexCredential.deployKeyDeployment(credential);
    const reference = Option.getOrElse(named.maybeReference, () => "(none)");
    const mismatches = [
      ...(named.teamId === backend.team ? [] : [`team ${named.teamId}, not ${backend.team}`]),
      ...(named.projectSlug === backend.project ? [] : [`project "${named.projectSlug}", not "${backend.project}"`]),
      ...(Option.contains(named.maybeReference, target.reference) ? [] : [`reference "${reference}", not "${target.reference}"`]),
    ];
    if (mismatches.length > 0) {
      return yield* Effect.fail(
        `${DEPLOY_KEY_SECRET} names deployment ${named.deployment.name}, which is not ${environment}'s: it has ${mismatches.join(", ")}. ` +
          `Use the production deploy key of the deployment jive.${BACKEND_CONVEX_KEY} describes, or set that deployment's reference to "${target.reference}" ` +
          `(a project's default production deployment has reference "production"; the Management API's PATCH /v1/deployments/${named.deployment.name} changes it).`,
      );
    }
    yield* Effect.log(
      `${environment} deploys to ${named.deployment.name} (${describeTarget(target)} of project "${named.projectSlug}"), the deployment ${DEPLOY_KEY_SECRET} names`,
    );
    return named.deployment;
  }

  /**
   * Keeps a preview from using up the allowance it shares with production: monthly limits at which Convex turns it off,
   * and an expiry at which Convex deletes it unless it is deployed again. Either one failing stops the deploy before any
   * code is pushed. The code of an earlier deploy may still be running then, so a preview whose limits could not be set
   * is left only as long as Convex's shortest expiry allows.
   */
  private *limitPreview(input: {
    readonly deployment: ConvexDeployment;
    readonly previewIdentifier: string;
    readonly config: EnvironmentConfig;
  }): EffectGen<void, string> {
    const { deployment, previewIdentifier, config } = input;
    const deploymentApi = this.dependencies.ConvexDeploymentApi;
    const management = this.dependencies.ConvexManagementApi;
    const limits = Option.getOrElse(config.usageLimits, () => DEFAULT_PREVIEW_USAGE_LIMITS);

    yield* Effect.log(`Usage limits on ${deployment.name}:`);
    const limited = yield* Effect.result(effunct(deploymentApi.ensureMonthlyUsageLimits.bind(deploymentApi))(deployment, limits));
    if (Result.isFailure(limited)) {
      const minutes = UNLIMITED_PREVIEW_LIFETIME_MINUTES;
      const expired = yield* Effect.result(effunct(management.expirePreview.bind(management))({ deployment, previewIdentifier, minutes }));
      const outcome = Result.isSuccess(expired)
        ? `Convex deletes ${deployment.name} in ${minutes} minutes unless a deploy sets them before then.`
        : `${deployment.name} may still be running without them, so delete it in the Convex dashboard. Its expiry could not be shortened: ${expired.failure}`;
      return yield* Effect.fail(`${limited.failure}\nStopping: a preview without its usage limits can use up what production needs. ${outcome}`);
    }

    yield* management.expirePreview({ deployment, previewIdentifier, minutes: PREVIEW_LIFETIME_MINUTES });
    yield* Effect.log(`Convex deletes ${deployment.name} in ${PREVIEW_LIFETIME_MINUTES / (24 * 60)} days unless it is deployed again`);
  }

  /**
   * With a team access token, pushes with a deploy key that exists only for this run: minted for this one
   * deployment, deleted when the push finishes or fails, and expiring on its own if this process dies first.
   */
  private *pushFunctionsWithMintedKey(input: {
    readonly deployment: ConvexDeployment;
    readonly environment: string;
    readonly context: PipelineContext;
    readonly maybeAfterDeploy: Option.Option<string>;
  }): EffectGen<void, string> {
    const { deployment, context } = input;
    const management = this.dependencies.ConvexManagementApi;
    const push = effunct(this.pushFunctions.bind(this));
    const keyName = `jive ${context.repository.owner}/${context.repository.name} ${context.sourceCommitSha.slice(0, 12)} ${Date.now()}`;

    yield* Effect.scoped(
      Effect.gen(function* () {
        const deployKey = yield* Effect.acquireRelease(effunct(management.createDeployKey.bind(management))({ deployment, name: keyName }), () =>
          pipe(
            effunct(management.deleteDeployKey.bind(management))({ deployment, name: keyName }),
            Effect.catchCause((cause) => Effect.logWarning(`Could not delete deploy key "${keyName}"; it expires on its own: ${String(cause)}`)),
          ),
        );
        yield* push({ ...input, deployKey });
      }),
    );
  }

  /** Pushes `convex/` with `deployKey`, then runs `afterDeploy` with it. */
  private *pushFunctions(input: {
    readonly deployKey: Redacted.Redacted<string>;
    readonly environment: string;
    readonly context: PipelineContext;
    readonly maybeAfterDeploy: Option.Option<string>;
  }): EffectGen<void, string> {
    const { deployKey, environment, context, maybeAfterDeploy } = input;
    const cli = this.dependencies.ConvexCli;
    yield* cli.deploy({ deployKey, message: `${context.repository.owner}/${context.repository.name}@${context.sourceCommitSha}` });
    if (Option.isSome(maybeAfterDeploy)) {
      yield* Effect.log(`Running ${maybeAfterDeploy.value}`);
      yield* cli.run({ deployKey, functionName: maybeAfterDeploy.value, args: { sourceCommitSha: context.sourceCommitSha, environment } });
    }
  }

  /**
   * Adds every declared domain the deployment lacks, reconciles its DNS records (`CNAME` to `convex.domains` and
   * verification `TXT` at `_convex_domains.<domain>`) through the organization's `domain-host` connector on non-Preview
   * environments, then points each destination's canonical URL at its canonical domain once Convex has verified it, and
   * at Convex's default otherwise. Convex accepts an unverified domain as canonical, which would send every client to a
   * host that does not answer yet. Domains the package no longer declares are reported, never deleted: removing one
   * takes a live hostname down.
   */
  private *applyCustomDomains(input: {
    readonly deployment: ConvexDeployment;
    readonly declared: ReadonlyArray<CustomDomain>;
    readonly organization: string;
    readonly isPreview: boolean;
  }): EffectGen<void, string> {
    const { deployment, declared, organization, isPreview } = input;
    const management = this.dependencies.ConvexManagementApi;
    const existing = yield* management.listCustomDomains(deployment);
    for (const domain of declared) {
      if (existing.some((e) => e.domain === domain.domain && e.destination === domain.destination)) continue;
      yield* Effect.log(`Adding custom domain ${domain.domain} (${domain.destination})`);
      yield* management.createCustomDomain({ deployment, domain: domain.domain, destination: domain.destination });
    }
    for (const domain of existing) {
      if (!declared.some((d) => d.domain === domain.domain && d.destination === domain.destination)) {
        yield* Effect.logWarning(`${domain.domain} (${domain.destination}) is on ${deployment.name} but not declared; leaving it`);
      }
    }

    if (!isPreview && declared.length > 0) {
      const uniqueDomains = Arr.dedupeWith(
        declared.map((entry) => entry.domain),
        (left, right) => normalizeDnsName(left) === normalizeDnsName(right),
      );
      for (const domain of uniqueDomains) {
        yield* this.reconcileCustomDomainDns({ organization, deployment, domain });
      }
    }

    const statuses = yield* management.listCustomDomains(deployment);
    const current = yield* this.dependencies.ConvexDeploymentApi.getCanonicalUrls(deployment);
    for (const destination of DESTINATIONS) {
      const maybeCanonical = Option.map(
        Arr.findFirst(declared, (d) => d.canonical && d.destination === destination),
        (d) => d.domain,
      );
      const maybeVerified = Option.filter(maybeCanonical, (domain) => statuses.some((s) => s.domain === domain && s.destination === destination && s.verified));
      if (Option.isSome(maybeCanonical) && Option.isNone(maybeVerified)) {
        const domain = maybeCanonical.value;
        yield* Effect.logWarning(
          `${domain} is not verified yet, so ${destination} keeps Convex's default URL. Its CNAME (${domain} -> ` +
            `${CONVEX_CUSTOM_DOMAIN_CNAME_TARGET}) and TXT (${CONVEX_CUSTOM_DOMAIN_TXT_PREFIX}.${domain} -> ` +
            `${deployment.name}) records are configured; the next deploy after Convex verifies them makes it canonical.`,
        );
      }
      const maybeWantedUrl = Option.map(maybeVerified, (domain) => `https://${domain}`);
      const currentUrl = destination === "convexCloud" ? current.convexCloud : current.convexSite;
      const isDefault = /\.convex\.(cloud|site)$/.test(new URL(currentUrl).hostname);
      const unchanged = Option.match(maybeWantedUrl, { onNone: () => isDefault, onSome: (url) => url === currentUrl });
      if (unchanged) continue;
      yield* Effect.log(`Setting the ${destination} canonical URL to ${Option.getOrElse(maybeWantedUrl, () => "Convex's default")}`);
      yield* this.dependencies.ConvexDeploymentApi.setCanonicalUrl({ deployment, destination, maybeUrl: maybeWantedUrl });
    }
  }

  /**
   * Resolves the owning zone for `domain` via suffix-walking `domain-host.zone get` and idempotently reconciles both
   * required Convex DNS record sets (`<zone>/<relativeName>/cname -> convex.domains` and
   * `<zone>/<txtRelativeName>/txt -> <deployment.name>`) via least-privilege `domain-host.record-set`.
   */
  private *reconcileCustomDomainDns(input: {
    readonly organization: string;
    readonly deployment: ConvexDeployment;
    readonly domain: string;
  }): EffectGen<void, string> {
    const { organization, deployment, domain } = input;
    const zone = yield* this.resolveZone(organization, domain);

    const cnameRelativeName = relativeDnsNameInZone(domain, zone.name);
    const cnameRecordSetId = recordSetId({ zone: zone.name, name: cnameRelativeName, type: "CNAME" });
    yield* this.reconcileRecordSet({
      organization,
      zone: zone.name,
      relativeName: cnameRelativeName,
      type: "CNAME",
      id: cnameRecordSetId,
      displayName: domain,
      desiredValue: CONVEX_CUSTOM_DOMAIN_CNAME_TARGET,
      matchesExisting: (value) => normalizeDnsName(value) === CONVEX_CUSTOM_DOMAIN_CNAME_TARGET,
    });

    const txtFqdn = `${CONVEX_CUSTOM_DOMAIN_TXT_PREFIX}.${normalizeDnsName(domain)}`;
    const txtRelativeName = relativeDnsNameInZone(txtFqdn, zone.name);
    const txtRecordSetId = recordSetId({ zone: zone.name, name: txtRelativeName, type: "TXT" });
    yield* this.reconcileRecordSet({
      organization,
      zone: zone.name,
      relativeName: txtRelativeName,
      type: "TXT",
      id: txtRecordSetId,
      displayName: txtFqdn,
      desiredValue: deployment.name,
      matchesExisting: (value) => normalizeTxtValue(value) === deployment.name,
    });
  }

  private *reconcileRecordSet(input: {
    readonly organization: string;
    readonly zone: string;
    readonly relativeName: string;
    readonly type: "CNAME" | "TXT";
    readonly id: string;
    readonly displayName: string;
    readonly desiredValue: string;
    readonly matchesExisting: (value: string) => boolean;
  }): EffectGen<void, string> {
    const { DomainHost } = this.dependencies;
    const maybeExisting = yield* DomainHost.getRecordSet(input.organization, input.id);
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      if (existing.values.length === 1 && Option.exists(Arr.head(existing.values), input.matchesExisting)) {
        yield* Effect.log(`DNS ${input.type} ${input.displayName} -> ${input.desiredValue} is already configured in zone ${input.zone} (${input.id})`);
        return;
      }
      yield* Effect.log(`Updating DNS ${input.type} ${input.displayName} (${input.id}) from [${existing.values.join(", ")}] to ${input.desiredValue}`);
      yield* DomainHost.updateRecordSet(input.organization, { id: existing.id, values: [input.desiredValue] });
      yield* Effect.log(`Updated DNS ${input.type} ${input.displayName} -> ${input.desiredValue} (${input.id})`);
      return;
    }

    yield* Effect.log(`Creating DNS ${input.type} ${input.displayName} -> ${input.desiredValue} (${input.id})`);
    yield* DomainHost.createRecordSet(input.organization, {
      zone: input.zone,
      name: input.relativeName,
      type: input.type,
      values: [input.desiredValue],
    });
    yield* Effect.log(`Created DNS ${input.type} ${input.displayName} -> ${input.desiredValue} (${input.id})`);
  }

  /**
   * Walks domain suffixes most-specific first via `domain-host.zone get` so a least-privilege grant on the owning zone
   * (e.g. `example.com`) succeeds even when narrower sub-zone probes (e.g. `api.example.com`) are refused or missing.
   * Fails hard with the collected refusal(s) when no candidate zone resolves.
   */
  private *resolveZone(organization: string, domain: string): EffectGen<DnsZone, string> {
    const { DomainHost } = this.dependencies;
    const candidates = candidateZonesFor(domain);
    const refusals: Array<string> = [];
    for (const candidate of candidates) {
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          return yield* DomainHost.getZone(organization, candidate);
        }),
      );
      if (Result.isFailure(attempt)) {
        refusals.push(attempt.failure);
        continue;
      }
      if (Option.isSome(attempt.success)) return attempt.success.value;
    }
    if (refusals.length > 0) {
      return yield* Effect.fail(
        `Cannot resolve DNS zone for "${domain}" in ${organization}'s domain-host (checked ${candidates.join(", ")}): ${refusals.join("; ")}`,
      );
    }
    return yield* Effect.fail(
      `No DNS zone matching "${domain}" was found in ${organization}'s domain-host (checked ${candidates.join(", ")}). Ensure the zone exists in ${organization}'s domain-host connector and is within its reach.`,
    );
  }
}

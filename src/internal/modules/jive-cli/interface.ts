import type { EffectGen } from "effective-modules";

/** One action on a resource of a Jive organization, as `jive org <organization> on <resource> <action>` runs it. */
export interface OrganizationAction {
  readonly organization: string;
  /** `<resource-provider>.<resource>`, such as `domain-host.zone` or `domain-host.record-set`. */
  readonly resource: string;
  readonly action: string;
  /** The action's arguments, given to the command as a JSON file. */
  readonly input: object;
}

/**
 * Jive's command line, which acts as this deploy job on its organization's resources: it proves the job is who it says
 * with the job's GitHub Actions ID token, and the organization's server runs the action through its connector. The job
 * itself never holds DNS provider credentials.
 */
export interface IJiveCli {
  /**
   * Runs the action and answers what the command printed on stdout, parsed as JSON. Fails with what it printed on
   * stderr when it exits non-zero, which is how a refusal of the organization's server or its connector reaches here.
   */
  on(action: OrganizationAction): EffectGen<unknown, string>;
}

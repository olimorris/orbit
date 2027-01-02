import type { AgentSpec } from "../agents/registry.ts";
import { allowedSitesNow, listedNow, offBy, type SandboxList } from "../config/sandbox-settings.ts";
import { reachOf, repoOf } from "./access.ts";
import { reachesGitHub } from "./github.ts";
import type { Env, Health } from "./interface.ts";
import { checkSandbox } from "./systems.ts";

/**
 * Decides whether a session, a probe or a check is sandboxed, which sites it reaches, and why not when it isn't (ADR 0094).
 * Whatever starts one or says where it runs asks here, so doctor and the prompts never say what isn't true of the session.
 * The supervisor loads this once, so it imports only what src/acp/session.ts already loads.
 */

type RoleRules = {
  /** The personal config's list that takes a repo's sessions of this role out of the sandbox. */
  optOutList: SandboxList;
  /** Whether it reaches the sites the user allows, besides its agent's own. */
  reachesAllowedSites: boolean;
};

const LOOKS_UP: RoleRules = { optOutList: "reposWithoutSandbox", reachesAllowedSites: true };
// A reviewer reads code that may be hostile, and a worker runs what it wrote, so neither gets the sites the others can reach.
const REVIEWS: RoleRules = { optOutList: "reposWithoutSandbox", reachesAllowedSites: false };
const BUILDS: RoleRules = { optOutList: "reposWithoutWorkerSandbox", reachesAllowedSites: false };

/** The session roles that run inside the sandbox: every one. `report` is a report step in `orbit run`, and `implement` is a worker. */
const ROLE_RULES = {
  orchestrator: LOOKS_UP,
  spec: LOOKS_UP,
  research: LOOKS_UP,
  design: LOOKS_UP,
  report: LOOKS_UP,
  helper: LOOKS_UP,
  review: REVIEWS,
  implement: BUILDS,
} satisfies Record<string, RoleRules>;

export type SandboxedRoleName = keyof typeof ROLE_RULES;

const rulesOfRole = (role: string | undefined): RoleRules | undefined =>
  role !== undefined && Object.hasOwn(ROLE_RULES, role) ? ROLE_RULES[role as SandboxedRoleName] : undefined;

/** What the user's settings say of one repo, for every role. */
export type RepoSandboxSettings = {
  /** Whether the repo is in each opt-out list. */
  isListed: Record<SandboxList, boolean>;
  allowedSites: string[] | "any";
};

/** The settings that count for one role, as its session's start takes them. */
type RoleSettings = { withoutSandbox: boolean; allowedSites?: string[] | "any" };

/** Picks the settings that go with a role's start. A role that's never sandboxed has none. */
export function settingsForRole(role: SandboxedRoleName, settings: RepoSandboxSettings): RoleSettings;
export function settingsForRole(role: string | undefined, settings: RepoSandboxSettings): Partial<RoleSettings>;
export function settingsForRole(role: string | undefined, settings: RepoSandboxSettings): Partial<RoleSettings> {
  const rules = rulesOfRole(role);
  if (!rules) return {};
  return {
    withoutSandbox: settings.isListed[rules.optOutList],
    ...(rules.reachesAllowedSites ? { allowedSites: settings.allowedSites } : {}),
  };
}

type Agent = Pick<AgentSpec, "label" | "guard">;

/** What is about to start. A check is a command Orbit runs on a task's code, so it has no agent. */
type Start =
  { kind: "session"; role: string | undefined; agent: Agent } | { kind: "probe"; agent: Agent } | { kind: "check" };

/** The settings a caller has read. Without withoutSandbox, the repo that cwd belongs to is looked up in the personal config. */
type GivenSettings = { allowedSites?: string[] | "any" } & (
  | { withoutSandbox: boolean; cwd?: string }
  | { withoutSandbox?: boolean; cwd: string }
);

export type SandboxQuestion = Start & GivenSettings;

/** Why something starts outside the sandbox. role: it's never sandboxed. agent: its agent has no sandbox settings. The rest are checkSandbox's. */
export type OutsideReason = Extract<Health, { works: false }>["reason"] | "role" | "agent";

export type SandboxDecision =
  | (Extract<Health, { works: true }> & {
      /** Every site it reaches, its agent's own included. The policy of a worker or a check adds the package registries. */
      sites: string[] | "any";
      /** It should reach any site, and has its agent's own alone because of githubClosed. */
      onlyOwnSites?: true;
    })
  | Extract<Health, { works: false }>
  | { works: false; reason: "role" | "agent"; why: string; fix?: undefined; recheck?: undefined };

/** What the rules and settings say before the sandbox is tried. */
type Plan =
  { never: SandboxDecision } | { never?: undefined; offBecause?: string; ownSites: string[]; sites: string[] | "any" };

function rulesOf(asked: SandboxQuestion): RoleRules | undefined {
  if (asked.kind === "check") return BUILDS;
  if (asked.kind === "session") return rulesOfRole(asked.role);
  // Only the sandbox holds this agent, so its probe is decided as its reviews are. Any other has its own lock.
  return asked.agent.guard.onlySandbox ? REVIEWS : undefined;
}

function isTakenOut(asked: SandboxQuestion, list: SandboxList): boolean {
  if (asked.withoutSandbox !== undefined) return asked.withoutSandbox;
  return listedNow(repoOf(asked.cwd!), list);
}

function planOf(asked: SandboxQuestion): Plan {
  const rules = rulesOf(asked);
  if (!rules) {
    const what = asked.kind === "probe" ? "a probe of this agent" : "a session with this role";
    return { never: { works: false, reason: "role", why: `${what} is never sandboxed` } };
  }
  const agent = asked.kind === "check" ? undefined : asked.agent;
  const needs = agent ? agent.guard.sandbox : { sites: [] };
  if (!needs)
    return { never: { works: false, reason: "agent", why: `Orbit has no sandbox settings for ${agent!.label}` } };
  const added = rules.reachesAllowedSites ? (asked.allowedSites ?? allowedSitesNow()) : [];
  return {
    offBecause: isTakenOut(asked, rules.optOutList) ? offBy(rules.optOutList) : undefined,
    ownSites: needs.sites,
    sites: reachOf(needs, added),
  };
}

/** Every site any of these reaches. */
function allSites(sites: (string[] | "any")[]): string[] | "any" {
  const lists = sites.filter((some) => some !== "any");
  return lists.length < sites.length ? "any" : [...new Set(lists.flat())];
}

/** What a check of the sandbox means for one plan. The check may have covered others, and only what reaches GitHub loses it. */
function decisionFrom(check: Health, { sites, ownSites }: Extract<Plan, { never?: undefined }>): SandboxDecision {
  if (!check.works) return check;
  const { githubClosed } = check;
  if (!githubClosed || !reachesGitHub(sites)) return { works: true, sites };
  if (sites === "any") return { works: true, githubClosed, sites: ownSites, onlyOwnSites: true };
  return { works: true, githubClosed, sites };
}

/**
 * Decides several at once, in the order asked, with one try of the sandbox between them and none when nothing would be inside. It's for
 * saying where they run: it's tried for all their sites together, so start a session from decideSandbox.
 * env: what they start with. A start needs this same object, because a system keeps what it checked for it.
 */
export async function decideSandboxes(asked: SandboxQuestion[], env: Env): Promise<SandboxDecision[]> {
  const plans = asked.map(planOf);
  const toTry = plans.filter((plan) => !plan.never).filter((plan) => !plan.offBecause);
  const tried = toTry.length
    ? await checkSandbox(env, undefined, allSites(toTry.map((plan) => plan.sites)))
    : undefined;
  const decide = async (plan: Plan): Promise<SandboxDecision> => {
    if (plan.never) return plan.never;
    // An untested system is the reason there, even in a listed repo, and checkSandbox puts that first.
    const check = plan.offBecause ? await checkSandbox(env, plan.offBecause, plan.sites) : tried!;
    return decisionFrom(check, plan);
  };
  return Promise.all(plans.map(decide));
}

/** Decides one session, probe or check. env: what it starts with. */
export async function decideSandbox(asked: SandboxQuestion, env: Env): Promise<SandboxDecision> {
  const [decision] = await decideSandboxes([asked], env);
  return decision!;
}

/** Where a session runs. none: its agent or this machine has no sandbox, so there's nothing to say about one. */
export type SandboxState = "inside" | "outside" | "none";

export function sandboxState(decision: SandboxDecision): SandboxState {
  if (decision.works) return "inside";
  const hasNoSandbox = ["platform", "role", "agent"].includes(decision.reason);
  return hasNoSandbox ? "none" : "outside";
}

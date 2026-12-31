import { $ } from "bun";
import { keepAwakeProblem } from "../awake.ts";
import { systemReadings, unreadable } from "../machine.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { MAX_SOCKET, serveFiles } from "../reload.ts";
import { ghForge, type Forge } from "../merge/forge.ts";
import { defaultBranch, originProblem, scratchOrigin } from "../tasks/git.ts";
import { agentKinds, agentList, agentNames, DEFAULT_AGENT, spec, type AgentKind } from "../acp/agents.ts";
import {
  checkAgent,
  heldLine,
  sandboxLine,
  type Capability,
  type Exec,
  type SandboxedRole,
} from "../acp/capability.ts";
import { linuxReady } from "./sandbox.ts";
import { checkPlugins } from "../acp/plugins.ts";
import { checkSandbox } from "../guard/sandbox.ts";
import { filtersSkills, keepsAgentMcp, loadsPlugins, type OfferedOption, type Probed } from "../acp/session.ts";
import {
  checkConfig,
  isAgent,
  instructionSkills,
  loadAddedAgents,
  loadSettings,
  loadWorkflow,
  modelSkills,
  pluginSkillRefusal,
  pluginsFor,
  skillsFor,
  type AgentRef,
  type SkillRole,
  type Settings,
  type Stage,
  type Workflow,
  type WorkflowStep,
} from "../config/workflow.ts";
import { isListed, offBy } from "../config/without-sandbox.ts";

/** One line of the report: what was checked, what Orbit found, and how to fix it when it's wrong. */
export type Check = {
  ok: boolean | "warn";
  label: string;
  detail: string;
  fix?: string;
  group: "Repo" | "Agents" | "Config";
};

/** Runs a command and returns whether it passed and what it printed. Tests pass a fake, so doctor needn't reach GitHub or Anthropic. */
export type { Exec };

const run: Exec = async (cmd, cwd) => {
  const r = await $`${cmd}`.cwd(cwd).quiet().nothrow();
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
};

/** Starts an agent far enough to read the config options it offers. `orbit doctor` passes the real one, tests pass a fake. */
export type Probe = (agent: AgentKind) => Promise<Probed | OfferedOption[]>;

/** at: where the role is written in workflow.yaml, as a path. A `lifecycle:` list is read by `orbit config` from the same path under stages. */
export type Role = {
  label: string;
  ref: AgentRef;
  access: "read-only" | "workspace-write";
  at?: (
    | string
    | number
  )[] /** The role a skills entry names for it. A helper has none: it gets only the skills start_helper names. */;
  skill?: SkillRole /** What the stage's instructions.skills names: Orbit turns those on for it too. */;
  instructions?: string;
};

/** The roles of one named lifecycle's stages. A stage not named after its kind adds its name, so no two labels match. */
function stageRoles(lifecycle: string, stages: (Stage | WorkflowStep)[]): Role[] {
  return stages.flatMap((s, n): Role[] => {
    if (s.kind === "merge") return [];
    const base = ["lifecycles", lifecycle, "stages", n];
    const skill: SkillRole =
      s.kind === "build" ? "worker" : s.kind === "review" ? "reviewer" : s.kind === "spec" ? "spec" : "report";
    const role = (
      label: string,
      ref: AgentRef,
      access: Role["access"] = "read-only",
      sub: (string | number)[] = [],
    ): Role => ({
      label: `${lifecycle}: ${label}${s.kind === "report" || s.name === s.kind ? "" : ` (${s.name})`}`,
      ref,
      access,
      at: [...base, ...sub],
      skill,
      instructions: (s as { instructions?: string }).instructions,
    });
    if (s.kind === "build")
      return [
        role("Implement", s, "workspace-write"),
        ...(s.escalate ? [role("Escalate", s.escalate, "workspace-write", ["escalate"])] : []),
      ];
    if (s.kind === "review")
      return [
        ...s.reviewers.map((ref, i) => role(`Reviewer ${i + 1}`, ref, "read-only", ["reviewers", i])),
        ...(s.fallback ? [role("Review fallback", s.fallback, "read-only", ["fallback"])] : []),
      ];
    return [role(s.kind === "spec" ? "Spec agent" : s.name.charAt(0).toUpperCase() + s.name.slice(1), s)];
  });
}

/** Every role a run starts an agent for, with what it may do to the files. */
export function rolesOf(w: Workflow, s: Settings): Role[] {
  const orchestrator: Role = {
    label: "Orchestrator",
    ref: s.orchestrator,
    access: "read-only",
    at: ["orchestrator"],
    skill: "orchestrator",
  };
  const helper: Role = { label: "Helper", ref: s.helper, access: "read-only", at: ["helper"] };
  const named = Object.entries(w.lifecycles ?? {}).flatMap(([name, l]) => stageRoles(name, l.stages));
  if (named.length) return [orchestrator, helper, ...named];
  return [
    orchestrator,
    helper,
    {
      label: "Spec agent",
      ref: w.spec,
      access: "read-only",
      at: ["stages", "spec"],
      skill: "spec",
      instructions: w.spec.instructions,
    },
    ...(w.research
      ? [
          {
            label: "Research",
            ref: w.research,
            access: "read-only" as const,
            at: ["stages", "build", "research"],
            skill: "report" as const,
            instructions: w.research.instructions,
          },
        ]
      : []),
    ...(w.design
      ? [
          {
            label: "Design",
            ref: w.design,
            access: "read-only" as const,
            at: ["stages", "build", "design"],
            skill: "report" as const,
            instructions: w.design.instructions,
          },
        ]
      : []),
    {
      label: "Implement",
      ref: w.implement,
      access: "workspace-write",
      at: ["stages", "build", "implement"],
      skill: "worker" as const,
      instructions: w.implement.instructions,
    },
    ...(w.implement.escalate
      ? [
          {
            label: "Escalate",
            ref: w.implement.escalate,
            access: "workspace-write" as const,
            at: ["stages", "build", "implement", "escalate"],
            skill: "worker" as const,
            instructions: w.implement.instructions,
          },
        ]
      : []),
    ...w.reviewers.map((ref, i) => ({
      label: `Reviewer ${i + 1}`,
      ref,
      access: "read-only" as const,
      at: ["stages", "review", "reviewers", i],
      skill: "reviewer" as const,
    })),
    ...(w.reviewFallback
      ? [
          {
            label: "Review fallback",
            ref: w.reviewFallback,
            access: "read-only" as const,
            at: ["stages", "review", "fallback"],
            skill: "reviewer" as const,
          },
        ]
      : []),
  ];
}

/**
 * Every agent the config can run. rolesOf leaves out the steps of named workflows, and a written lifecycle's extra
 * stages, such as a second build. Either can run on the default agent without naming it.
 */
function agentsUsedBy(workflow: Workflow, roles: Role[]): Set<string> {
  const workflowSteps = Object.values(workflow.workflows).flatMap((named) => named.steps);
  const stagesAndSteps = stageRoles("", [...workflow.lifecycle, ...workflowSteps]);
  return new Set([...roles, ...stagesAndSteps].map((role) => role.ref.agent));
}

/** The roles that only read, whose sessions run in the sandbox where their agent can. A helper has no skill. */
export const sandboxedRoles = (roles: Role[]): SandboxedRole[] =>
  roles.flatMap((r) => {
    const role =
      r.label === "Helper"
        ? ("helper" as const)
        : r.skill === "orchestrator" || r.skill === "spec" || r.skill === "report" || r.skill === "reviewer"
          ? r.skill
          : undefined;
    return role && isAgent(r.ref.agent) ? [{ role, agent: r.ref.agent }] : [];
  });
/** The agents that build, each once, the ones a stage escalates to included. */
export const workerAgents = (roles: Role[]): AgentKind[] => [
  ...new Set(roles.filter((r) => r.skill === "worker" && isAgent(r.ref.agent)).map((r) => r.ref.agent)),
];

/** Checks what Orbit needs, and says what to do about anything missing. A probe also checks each role's agent offers what the role needs. */
export async function doctor(
  repo: string,
  forge: Pick<Forge, "required" | "squashAllowed"> = ghForge,
  probe?: Probe,
  exec: Exec = run,
  home = homedir(),
  findAwakeProblem: () => Promise<string | undefined> = keepAwakeProblem,
  root?: string,
  machine = systemReadings(),
): Promise<Check[]> {
  const checks: Check[] = [];
  let group: Check["group"] = "Repo";
  const add = (ok: Check["ok"], label: string, detail: string, fix?: string) =>
    checks.push({ ok, label, detail, fix, group });

  const inRepo = await exec(["git", "rev-parse", "--is-inside-work-tree"], repo);
  if (!inRepo.ok) {
    add(false, "Git", "not a git repo", "Run orbit inside a git repo.");
    return checks;
  }
  const head = await exec(["git", "rev-parse", "HEAD"], repo);
  add(
    head.ok,
    "Git",
    head.ok ? "repo has commits" : "no commits yet",
    head.ok ? undefined : "Commit once, so tasks have something to branch from.",
  );
  const origin = await originProblem(repo);
  const scratch = !origin && (await scratchOrigin(repo));
  add(
    !origin,
    "Remote",
    origin?.problem ??
      (scratch ? "origin is a local folder in the task temp folder (live test)" : "origin is on GitHub"),
    origin?.fix,
  );
  const gh = await exec(["gh", "auth", "status"], repo);
  add(
    gh.ok,
    "gh",
    gh.ok
      ? "Logged in, so Orbit can open PRs."
      : "Not logged in or not installed. Run `gh auth login` so Orbit can open PRs.",
  );

  group = "Agents";
  loadAddedAgents(home);
  // A config that doesn't read is reported under Config below.
  let roles: Role[] = [];
  // With no readable config, the default agent counts as used.
  let agentsUsed = new Set<string>([DEFAULT_AGENT]);
  let orchestrator: Settings["orchestrator"] | undefined;
  let keepAwake: boolean | undefined;
  let holdNewWorkWhenMachineBusy = false;
  let maxAcrossReposWhenQuiet: number | undefined;
  let reposWithoutSandbox: string[] = [],
    reposWithoutWorkerSandbox: string[] = [];
  let anySite = true;
  let sockets: string[] | undefined;
  let skills: Settings["skills"];
  let models: Settings["modelSkills"];
  let plugins: Settings["plugins"];
  try {
    const settings = await loadSettings(repo, home);
    orchestrator = settings.orchestrator;
    keepAwake = settings.keepAwake;
    holdNewWorkWhenMachineBusy = settings.holdNewWorkWhenMachineBusy;
    maxAcrossReposWhenQuiet = settings.workers.maxAcrossReposWhenQuiet;
    reposWithoutSandbox = settings.reposWithoutSandbox;
    sockets = settings.orchestrator.sandboxAllows?.unixSockets;
    anySite = !settings.allowedSitesForAllButWorkersAndReviewers;
    reposWithoutWorkerSandbox = settings.reposWithoutWorkerSandbox;
    skills = settings.skills;
    models = settings.modelSkills;
    plugins = settings.plugins;
    const workflow = await loadWorkflow(repo, home);
    roles = rolesOf(workflow, settings);
    agentsUsed = agentsUsedBy(workflow, roles);
  } catch {}
  const yaml = await Bun.file(join(repo, ".orbit/workflow.yaml"))
    .text()
    .catch(() => "");
  // Parsed, so a comment names nobody. It still counts the agents of a workflow that parses but can't be loaded.
  const written = new Set<unknown>();
  try {
    parse(yaml, (key, value) => {
      if (key === "agent") written.add(value);
      return value;
    });
  } catch {}
  const kindsUsed = agentKinds().filter((kind) => agentsUsed.has(kind) || written.has(kind));
  const capabilities = new Map<AgentKind, Capability>();
  // Each agent is started once, however many lines need what it offers.
  const probes = new Map<AgentKind, Promise<Probed | OfferedOption[] | Error>>();
  const started = (kind: AgentKind) => {
    if (!probe) return undefined;
    if (!probes.has(kind))
      probes.set(
        kind,
        probe(kind).catch((e) => (e instanceof Error ? e : new Error(String(e)))),
      );
    return probes.get(kind);
  };
  const onlySandbox = (k: AgentKind) => !!spec(k).guard.onlySandbox;
  const withoutSandbox = isListed(repo, reposWithoutSandbox, home);
  const sandboxed = kindsUsed.some(onlySandbox)
    ? await checkSandbox(process.env, withoutSandbox ? offBy("reposWithoutSandbox") : undefined)
    : undefined;
  /** Agents already reported as unable to start, so their roles don't say it again. */
  const down = new Set<AgentKind>();
  // An agent the config doesn't use gets no line, and isn't started.
  for (const kind of kindsUsed) {
    const cap = await checkAgent(kind, { exec, repo, used: true, root, home });
    capabilities.set(kind, cap);
    for (const l of cap.lines) add(l.ok, l.label, l.detail, l.fix);
    if (!onlySandbox(kind) || !sandboxed) continue;
    // With no program there's nothing to start.
    const found = cap.lines.every((l) => l.ok === true);
    if (!found) {
      down.add(kind);
      continue;
    }
    const got = sandboxed.works ? await started(kind) : undefined;
    const line = heldLine(kind, true, sandboxed, got);
    if (!sandboxed.works || got instanceof Error) down.add(kind);
    add(line.ok, line.label, line.detail, line.fix);
  }

  // Each role's agent, model and effort, and whether the agent offers what the role needs: what its guard needs, the model and the effort.
  // A role with an unknown agent has nothing to probe. It fails under Config below.
  roles = roles.filter((r) => isAgent(r.ref.agent));
  const sandbox = await sandboxLine(
    sandboxedRoles(roles),
    withoutSandbox,
    anySite,
    linuxReady,
    { workers: workerAgents(roles), off: isListed(repo, reposWithoutWorkerSandbox, home) },
    sockets,
  );
  if (sandbox) add(sandbox.ok, sandbox.label, sandbox.detail, sandbox.fix);
  if (roles.length) {
    const found = new Map<AgentKind, OfferedOption[] | Error>();
    // Whether each agent takes pasted images. A probe that only lists options says nothing about it.
    const images = new Map<AgentKind, boolean>();
    // Which MCP transports each agent takes, when the probe says.
    const mcp = new Map<AgentKind, { http: boolean; stdio: boolean }>();
    // The slash commands each agent advertised, when the probe says.
    const commands = new Map<AgentKind, string[]>();
    if (probe)
      for (const kind of new Set(roles.map((r) => r.ref.agent))) {
        if (down.has(kind)) continue;
        const got = (await started(kind))!;
        if (got instanceof Error || Array.isArray(got)) found.set(kind, got);
        else {
          found.set(kind, got.options);
          images.set(kind, got.images);
          if (got.mcp) mcp.set(kind, got.mcp);
          if (got.commands) commands.set(kind, got.commands);
        }
      }
    for (const { label, ref, access, skill } of roles) {
      const reviewer = skill === "reviewer";
      const shown = `${ref.agent}${ref.model ? " " + ref.model : ""}${ref.effort ? ", effort " + ref.effort : ""}`;
      const offered = found.get(ref.agent);
      // Which agent, model and effort a role has is `orbit config`'s. Here a role is a probe that passes or fails.
      const cap = capabilities.get(ref.agent)!;
      // An agent whose guard rules the role out can't run it, whatever a probe finds.
      const { refused } = cap.role({ access, reviewer });
      if (refused) {
        add(false, label, shown, refused);
        continue;
      }
      if (!probe || down.has(ref.agent)) continue;
      if (offered instanceof Error) {
        add("warn", label, `${shown} · couldn't start ${ref.agent} to check it`, offered.message.split("\n")[0]);
        continue;
      }
      const { problems, kept } = cap.role({ access, reviewer, model: ref.model, effort: ref.effort }, offered);
      add(
        !problems.length,
        label,
        problems.length
          ? shown
          : `${ref.agent} starts and offers what the role needs · ${access === "read-only" ? "read-only" : "edits its worktree"}, kept by ${kept}`,
        problems.join(" ") || undefined,
      );
    }
    // Whether the orchestrator keeps its agent's own MCP servers. An agent that can't never starts with the setting on.
    if (orchestrator && isAgent(orchestrator.agent)) {
      const on = orchestrator.useAgentsOwnMcpServers === true;
      const ok = !on || keepsAgentMcp(orchestrator.agent);
      add(
        ok,
        "Agent MCP",
        ok
          ? "the orchestrator can keep its agent's own MCP servers"
          : "on · the orchestrator can't keep its agent's own MCP servers",
        ok
          ? undefined
          : `${orchestrator.agent} can't keep its own MCP servers. Set orchestrator.useAgentsOwnMcpServers to false, or switch the orchestrator's agent.`,
      );
    }
    // Skills: Claude limits each role to its list. An agent that can only keep all or none fails when a role on it is given skills.
    for (const kind of new Set(roles.map((r) => r.ref.agent))) {
      if (filtersSkills(kind)) {
        // A plugin's skill stops its session starting when the plugin is off for the role.
        const wrong = new Map<string, string[]>();
        for (const r of roles) {
          if (r.ref.agent !== kind || !r.skill || r.skill === "orchestrator") continue;
          const refused = await pluginSkillRefusal(
            [...skillsFor(skills, r.skill, instructionSkills(r.instructions)), ...modelSkills(models, r.ref)],
            r.skill,
            plugins ?? [],
            repo,
            exec,
          );
          if (!refused) continue;
          const why = `The skill "${refused.name}" can't be used: ${refused.why}.`;
          wrong.set(why, [...(wrong.get(why) ?? []), r.label]);
        }
        if (wrong.size)
          add(
            false,
            `Skills (${kind})`,
            `${[...new Set([...wrong.values()].flat())].join(", ")} · given a plugin's skill that can't load`,
            [...wrong.keys()].join(" "),
          );
        else
          add(
            true,
            `Skills (${kind})`,
            "limits each role to the skills it's given · stage agents get none unless skills: or modelSkills: names them",
          );
        continue;
      }
      const limited = roles
        .filter((r) => r.ref.agent === kind)
        .filter((r) => {
          const got = r.skill ? skillsFor(skills, r.skill, instructionSkills(r.instructions)) : [];
          return got !== "all" && got.length > 0;
        });
      // The orchestrator and helpers never get a model's skills.
      const bundled = roles.filter(
        (r) => r.ref.agent === kind && r.skill && r.skill !== "orchestrator" && modelSkills(models, r.ref).length,
      );
      const failing = roles.filter((r) => limited.includes(r) || bundled.includes(r));
      const fixes = [
        ...(limited.length ? [`Take the skills entries off ${limited.map((r) => r.label).join(", ")}.`] : []),
        ...(bundled.length
          ? [
              `Take the skills off ${[...new Set(bundled.map((r) => `${kind}/${r.ref.model}`))].join(", ")} in \`modelSkills\` in config.json, which ${bundled.map((r) => r.label).join(", ")} ${bundled.length === 1 ? "runs" : "run"} on.`,
            ]
          : []),
      ];
      if (failing.length)
        add(
          false,
          `Skills (${kind})`,
          `${failing.map((r) => r.label).join(", ")} · given skills ${kind} can't limit`,
          `${kind} can only keep all its skills or none. ${fixes.join(" ")} Or give ${failing.length === 1 ? "that role" : "those roles"} another agent.`,
        );
      else
        add(
          "warn",
          `Skills (${kind})`,
          "can only keep all its skills or none · every role keeps all of them",
          `${kind} can't hide the user's skills from stage agents, so they keep every one. A skills entry for a role on ${kind}, or a models entry for its model, stops it starting.`,
        );
    }
    // Plugins: each one a role turns on is installed and safe to load, on an agent that can load it.
    for (const kind of plugins ? new Set(roles.map((r) => r.ref.agent)) : []) {
      const label = `Plugins (${kind})`;
      const on = roles
        .filter((r) => r.ref.agent === kind)
        .map((r) => ({
          label: r.label,
          ids: r.skill && r.skill !== "orchestrator" ? pluginsFor(plugins, r.skill) : [],
        }))
        .filter((r) => r.ids.length);
      const ids = [...new Set(on.flatMap((r) => r.ids))];
      const named = (id: string) =>
        on
          .filter((r) => r.ids.includes(id))
          .map((r) => r.label)
          .join(", ");
      if (!ids.length) {
        add(true, label, "no role on it has a plugin on");
        continue;
      }
      if (!loadsPlugins(kind)) {
        add(
          false,
          label,
          `${on.map((r) => r.label).join(", ")} · can't load ${ids.join(", ")}`,
          `${kind} can't load Claude Code plugins, so ${on.length === 1 ? "that role" : "those roles"} won't start. Take the role off the entry in \`plugins\` in config.json, or give it another agent.`,
        );
        continue;
      }
      // A dependency has to be on for the same roles, so each set of plugins is checked as its roles have it.
      const problems = new Map<string, string>();
      for (const set of new Set(on.map((r) => r.ids.join("\n"))))
        for (const p of (await checkPlugins(set.split("\n"), repo, exec)).problems) problems.set(p.id, p.why);
      if (problems.size)
        add(
          false,
          label,
          [...problems.keys()].map((id) => `${named(id)} · ${id} can't be turned on`).join(" · "),
          [...problems].map(([id, why]) => `${id}: ${why}.`).join(" "),
        );
      else add(true, label, `turns on ${ids.map((id) => `${id} (${named(id)})`).join(", ")}`);
    }
    // Compacting needs the agent's own `compact` command.
    if (orchestrator && isAgent(orchestrator.agent) && orchestrator.compactAtTokens > 0) {
      const offered = commands.get(orchestrator.agent);
      const at = `compacts past ${orchestrator.compactAtTokens} tokens`;
      if (!offered)
        add(
          "warn",
          "Compact",
          `${at} · not checked`,
          "Run orbit doctor with the agent installed, to see if it offers a compact command.",
        );
      else if (offered.includes("compact"))
        add(true, "Compact", `${at} · ${orchestrator.agent} offers a compact command`);
      else
        add(
          "warn",
          "Compact",
          `${at} · ${orchestrator.agent} offers no compact command`,
          `Set orchestrator.compactAtTokens to 0, or switch the orchestrator's agent.`,
        );
    }
    // Orbit's own tools, such as submit_*, reach an agent over http, so an agent without it can't hand anything in. stdio is only for the user's own MCP servers.
    for (const [kind, caps] of mcp) {
      if (!caps.http)
        add(
          false,
          `MCP (${kind})`,
          "doesn't take MCP servers over http",
          `Orbit's own tools (submit_*) reach ${kind} over http, so it can't hand in work. Update its adapter, or use another agent.`,
        );
      else if (!caps.stdio)
        add(
          "warn",
          `MCP (${kind})`,
          "takes MCP servers over http, not stdio",
          `Orbit's own tools work. Your own stdio MCP servers won't start in a ${kind} session.`,
        );
      else add(true, `MCP (${kind})`, "takes MCP servers over http and stdio");
    }
    // Pasted images go to the orchestrator and the spec agent. An agent that can't take them is a warning: messages with images are refused, the rest works.
    for (const [kind, takes] of images) {
      if (!takes)
        add(
          "warn",
          `Images (${kind})`,
          "can't take pasted images",
          `Messages with an [Image N] to ${kind} are refused. Text messages work as before.`,
        );
    }
  }

  group = "Config";
  const awakeProblem = keepAwake ? await findAwakeProblem() : undefined;
  if (awakeProblem)
    add(
      "warn",
      "Keep awake",
      "on · Orbit can't keep this machine awake",
      `${awakeProblem} Tasks run as usual, but the machine may sleep.`,
    );
  const unread = holdNewWorkWhenMachineBusy ? await unreadable(machine) : [];
  if (unread.length)
    add(
      "warn",
      "Hold new work",
      `on · Orbit can't read this machine's ${unread.join(" or ")}`,
      `Orbit carries on as if there's room, so nothing waits for ${unread.join(" or ")}.`,
    );
  const unknown = maxAcrossReposWhenQuiet ? await unreadable(machine, undefined, true) : [];
  if (unknown.length)
    add(
      "warn",
      "Max when quiet",
      `${maxAcrossReposWhenQuiet} · Orbit can't read this machine's ${unknown.join(" or ")}`,
      "Orbit can't tell when it's quiet, so no task starts past your normal limits. They work as usual.",
    );
  const problems = await checkConfig(repo, home);
  const wf = Bun.file(join(repo, ".orbit/workflow.yaml"));
  let y: any = {};
  let invalid: string | undefined;
  try {
    y = parse(await wf.text().catch(() => "")) ?? {};
  } catch (e) {
    invalid = String(e instanceof Error ? e.message : e).split("\n")[0];
  }
  // Read as loadWorkflow does: stages.merge, else a top-level merge.
  const merge = y.stages?.merge ?? y.merge ?? {};
  // Merging is off at maxRisk none, and merge.requiredChecks names the checks itself, so GitHub's list only matters otherwise.
  if (
    !origin &&
    !scratch &&
    merge.maxRisk &&
    merge.maxRisk !== "none" &&
    !merge.requiredChecks &&
    !merge.withoutChecks
  ) {
    const base = await defaultBranch(repo).catch((e: Error) => e);
    const required = base instanceof Error ? undefined : await forge.required(repo, base);
    if (base instanceof Error) add("warn", "Required checks", "can't read GitHub's required checks", base.message);
    else if (!required)
      add(
        "warn",
        "Required checks",
        `can't read GitHub's required checks for ${base} (no permission, no branch protection, or gh isn't logged in)`,
        "Until it can, the merge gate holds every PR for you. Name the checks in merge.requiredChecks, set merge.withoutChecks: true for a repo with no CI, or fix gh access.",
      );
    else if (!required.length)
      add(
        "warn",
        "Required checks",
        `${base} has no required checks on GitHub`,
        "The merge gate holds every PR for you. Name the checks in merge.requiredChecks, require one in the repo's rules, or set merge.withoutChecks: true.",
      );
  }
  if (!origin && !scratch && forge.squashAllowed && (await forge.squashAllowed(repo)) === false)
    add(
      "warn",
      "Squash merges",
      "the repo doesn't allow squash merges",
      "main won't get one conventional commit per task. Turn on \"Allow squash merging\" in the repo's settings.",
    );
  const socket = serveFiles(repo).socket;
  if (socket.length > MAX_SOCKET)
    add(
      "warn",
      "Serve socket",
      `the socket path is ${socket.length} characters, and a unix socket takes at most ${MAX_SOCKET}`,
      "Move the repo to a shorter path to use `orbit serve`. The TUI still runs.",
    );
  const labelOf = (file: string) => (file.endsWith(".yaml") ? "Workflow" : "Settings");
  if (!(await wf.exists()))
    add("warn", "workflow", "No .orbit/workflow.yaml, so Orbit uses its defaults. Run `orbit init` to write one.");
  else if (invalid) add(false, "Workflow", "isn't valid YAML", invalid);
  else if (!problems.lifecycle.length && !problems.unknownAgents.some((p) => labelOf(p.file) === "Workflow"))
    add(true, "Workflow", ".orbit/workflow.yaml");
  for (const p of problems.lifecycle) add(false, labelOf(p.file), p.message, "Orbit won't launch until this is fixed.");
  for (const p of problems.unknownAgents)
    add(
      false,
      labelOf(p.file),
      p.message,
      `${agentList(agentNames)} can do any job. Not ${p.agent}. Another ACP agent can review once it's in \`addedAgents\` in ~/.config/orbit/config.json.`,
    );
  for (const p of problems.skipped) add("warn", labelOf(p.file), p.message);
  const cfg = Bun.file(join(repo, ".orbit/config.json"));
  if (await cfg.exists()) {
    try {
      JSON.parse(await cfg.text());
      add(true, "Settings", ".orbit/config.json");
    } catch (e) {
      add(false, "Settings", ".orbit/config.json isn't valid JSON", String(e instanceof Error ? e.message : e));
    }
  }
  // A merge: block that can't be read turns merging off.
  if (!invalid && !problems.lifecycle.length) {
    const off = await loadWorkflow(repo, home)
      .then((w) => w.merge.problem)
      .catch(() => undefined);
    if (off) add("warn", "merge", off, "Merging is off until this is fixed.");
    // withoutReview drops a guarantee, so say so wherever it's on.
    const w = await loadWorkflow(repo, home).catch(() => undefined);
    if (w) {
      const on = w.lifecycles
        ? Object.entries(w.lifecycles)
            .filter(([, l]) => l.stages.some((s) => s.kind === "merge" && s.policy.withoutReview))
            .map(([n]) => n)
        : undefined;
      const single = !w.lifecycles && w.merge.withoutReview;
      if (on?.length || single)
        add(
          "warn",
          "Merge without review",
          `merge.withoutReview is on${on?.length ? ` (${on.join(", ")})` : ""}`,
          "PRs with no review stage merge when the other merge rules pass. Set it to false to hold them for you.",
        );
      const lifes: { name?: string; stages: { kind: string }[]; merge: any }[] = w.lifecycles
        ? Object.entries(w.lifecycles).map(([name, l]) => ({
            name,
            stages: l.stages,
            merge: (l.stages.find((s) => s.kind === "merge") as any)?.policy ?? {},
          }))
        : [{ stages: w.lifecycle, merge: w.merge }];
      const blocked = lifes.map((l) => ({ l, b: withoutReviewBlocks(l.stages, l.merge) })).filter((x) => x.b);
      for (const { l, b } of blocked) {
        const why = [
          b!.review && "the lifecycle has a review stage",
          b!.risk && "maxRisk is none, so every PR waits for you",
        ]
          .filter(Boolean)
          .join(" and ");
        const fixes = [
          b!.review && "Write a `lifecycle:` with no review stage.",
          b!.risk && "Set `maxRisk: medium` or higher.",
        ]
          .filter(Boolean)
          .join(" ");
        add(
          "warn",
          "Merge without review",
          `merge.withoutReview has no effect${l.name ? ` in ${l.name}` : ""} because ${why}`,
          fixes,
        );
      }
    }
  }
  return checks;
}

/** Why merge.withoutReview can't take effect for this lifecycle, if it's on: a review stage, or maxRisk none. */
export function withoutReviewBlocks(
  stages: { kind: string }[],
  merge: { withoutReview?: boolean; maxRisk?: string },
): { review: boolean; risk: boolean } | undefined {
  if (!merge.withoutReview) return undefined;
  const review = stages.some((s) => s.kind === "review"),
    risk = merge.maxRisk === "none";
  return review || risk ? { review, risk } : undefined;
}

/** Breaks text at spaces into lines of at most `max` visible characters (colour codes don't count). A word longer than that stays whole. */
function wrapWords(text: string, max: number): string[] {
  // eslint-disable-next-line no-control-regex
  const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
  const out: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && visible(cur) + 1 + visible(word) > max) {
      out.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Prints like other CLIs' doctors: coloured marks, a fix under anything wrong, then a summary. Only the warnings and failures
 * are listed, or with `all` every check, grouped. With nothing wrong it's one line.
 */
export function formatChecks(
  checks: Check[],
  opts: { colour: boolean; repo: string; all?: boolean; columns?: number },
): string {
  const c = (code: number, s: string) => (opts.colour ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = (s: string) => c(32, s),
    yellow = (s: string) => c(33, s),
    red = (s: string) => c(31, s),
    dim = (s: string) => c(2, s),
    bold = (s: string) => c(1, s);
  const mark = (k: Check) => (k.ok === true ? green("✓") : k.ok === "warn" ? yellow("!") : red("✗"));
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const problems = checks.filter((k) => k.ok === false).length;
  const warnings = checks.filter((k) => k.ok === "warn").length;
  if (!problems && !warnings && !opts.all) return green(`✓ ${plural(checks.length, "check")} passed`);
  const cols = opts.columns ?? (process.stdout.isTTY && process.stdout.columns ? process.stdout.columns : 80);
  const shown = opts.all ? checks : checks.filter((k) => k.ok !== true);
  const width = Math.max(...shown.map((k) => k.label.length)) + 2;
  const lines = [`${bold("Orbit doctor")} ${dim(opts.repo)}`];
  for (const group of ["Repo", "Agents", "Config"] as const) {
    const inGroup = shown.filter((k) => k.group === group);
    if (!inGroup.length) continue;
    lines.push("", bold(group));
    for (const k of inGroup) {
      lines.push(`  ${mark(k)} ${k.label.padEnd(width)}${dim(k.detail)}`);
      if (k.fix) {
        const indent = 4 + width + 2; // under the text after the arrow
        const fixLines = wrapWords(k.fix, Math.max(20, cols - indent));
        fixLines.forEach((l, i) =>
          lines.push(
            i === 0
              ? `    ${" ".repeat(width)}${k.ok === "warn" ? yellow("→") : red("→")} ${l}`
              : `${" ".repeat(indent)}${l}`,
          ),
        );
      }
    }
  }
  lines.push(
    "",
    problems
      ? red(
          `✗ ${plural(problems, "problem")}${warnings ? ", " + plural(warnings, "warning") : ""}. Fix the problems before running Orbit.`,
        )
      : warnings
        ? yellow(`! No problems, ${plural(warnings, "warning")}. Orbit will run.`)
        : green("✓ No problems. Orbit is ready."),
  );
  return lines.join("\n");
}

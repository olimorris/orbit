import { $ } from "bun";
import { canKeepAwake } from "../awake.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { ghForge, type Forge } from "../merge/forge.ts";
import { defaultBranch, originProblem, taskMessage } from "../tasks/git.ts";
import { keepsAgentMcp, type AgentKind, type OfferedOption, type Probed } from "../acp/session.ts";
import { autonomyOf, isAutonomy } from "../config/autonomy.ts";
import { isKind } from "../config/lifecycle.ts";
import { checkConfig, commitsOf, commitsProblems, isAgent, loadSettings, loadWorkflow, type AgentRef, type Settings, type Stage, type Workflow } from "../config/workflow.ts";

/** One line of the report: what was checked, what Ratchet found, and how to fix it when it's wrong. */
export type Check = { ok: boolean | "warn"; label: string; detail: string; fix?: string; group: "Repo" | "Agents" | "Config" };

/** Runs a command and returns whether it passed and what it printed. Tests pass a fake, so doctor needn't reach GitHub or Anthropic. */
export type Exec = (cmd: string[], cwd: string) => Promise<{ ok: boolean; out: string }>;

const run: Exec = async (cmd, cwd) => {
  const r = await $`${cmd}`.cwd(cwd).quiet().nothrow();
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
};

/** Starts an agent far enough to read the config options it offers. `ratchet doctor` passes the real one, tests pass a fake. */
export type Probe = (agent: AgentKind) => Promise<Probed | OfferedOption[]>;

type Role = { label: string; ref: AgentRef; access: "read-only" | "workspace-write" };

/** The roles of one named lifecycle's stages. A stage not named after its kind adds its name, so no two labels match. */
function stageRoles(lifecycle: string, stages: Stage[]): Role[] {
  return stages.flatMap((s): Role[] => {
    if (s.kind === "merge") return [];
    const role = (label: string, ref: AgentRef, access: Role["access"] = "read-only"): Role =>
      ({ label: `${lifecycle}: ${label}${s.kind === "report" || s.name === s.kind ? "" : ` (${s.name})`}`, ref, access });
    if (s.kind === "build") return [
      role("Implement", s, "workspace-write"),
      ...(s.escalate ? [role("Escalate", s.escalate, "workspace-write")] : []),
    ];
    if (s.kind === "review") return [
      ...s.reviewers.map((ref, i) => role(`Reviewer ${i + 1}`, ref)),
      ...(s.fallback ? [role("Review fallback", s.fallback)] : []),
    ];
    return [role(s.kind === "spec" ? "Spec agent" : s.name.charAt(0).toUpperCase() + s.name.slice(1), s)];
  });
}

/** Every role a run starts an agent for, with what it may do to the files. */
function rolesOf(w: Workflow, s: Settings): Role[] {
  const orchestrator: Role = { label: "Orchestrator", ref: s.orchestrator, access: "read-only" };
  const named = Object.entries(w.lifecycles ?? {}).flatMap(([name, l]) => stageRoles(name, l.stages));
  if (named.length) return [orchestrator, ...named];
  return [
    orchestrator,
    { label: "Spec agent", ref: w.spec, access: "read-only" },
    ...(w.research ? [{ label: "Research", ref: w.research, access: "read-only" as const }] : []),
    ...(w.design ? [{ label: "Design", ref: w.design, access: "read-only" as const }] : []),
    { label: "Implement", ref: w.implement, access: "workspace-write" },
    ...(w.implement.escalate ? [{ label: "Escalate", ref: w.implement.escalate, access: "workspace-write" as const }] : []),
    ...w.reviewers.map((ref, i) => ({ label: `Reviewer ${i + 1}`, ref, access: "read-only" as const })),
    ...(w.reviewFallback ? [{ label: "Review fallback", ref: w.reviewFallback, access: "read-only" as const }] : []),
  ];
}

/** Checks what Ratchet needs, and says what to do about anything missing. A probe also checks each role's agent offers what the role needs. */
export async function doctor(repo: string, forge: Pick<Forge, "required"> = ghForge, probe?: Probe, exec: Exec = run, home = homedir(), awake = canKeepAwake()): Promise<Check[]> {
  const checks: Check[] = [];
  let group: Check["group"] = "Repo";
  const add = (ok: Check["ok"], label: string, detail: string, fix?: string) => checks.push({ ok, label, detail, fix, group });

  const inRepo = await exec(["git", "rev-parse", "--is-inside-work-tree"], repo);
  if (!inRepo.ok) { add(false, "Git", "not a git repo", "Run ratchet inside a git repo."); return checks; }
  const head = await exec(["git", "rev-parse", "HEAD"], repo);
  add(head.ok, "Git", head.ok ? "repo has commits" : "no commits yet", head.ok ? undefined : "Commit once, so tasks have something to branch from.");
  const origin = await originProblem(repo);
  add(!origin, "Remote", origin?.problem ?? "origin is on GitHub", origin?.fix);
  const gh = await exec(["gh", "auth", "status"], repo);
  add(gh.ok, "gh", gh.ok ? "Logged in, so Ratchet can open PRs." : "Not logged in or not installed. Run `gh auth login` so Ratchet can open PRs.");

  group = "Agents";
  // A config that doesn't read is reported under Config below.
  let roles: Role[] = [];
  let orchestrator: Settings["orchestrator"] | undefined;
  let keepAwake: boolean | undefined;
  try {
    const settings = await loadSettings(repo, home);
    orchestrator = settings.orchestrator;
    keepAwake = settings.keepAwake;
    roles = rolesOf(await loadWorkflow(repo, home), settings);
  } catch {}
  const claude = await exec(["claude", "auth", "status"], repo);
  let auth: { loggedIn?: boolean; authMethod?: string } = {};
  try { auth = JSON.parse(claude.out); } catch {}
  // Claude only fails the check when a role uses it, or when the config didn't read and nobody can tell.
  const usesClaude = !roles.length || roles.some((r) => r.ref.agent === "claude");
  add(auth.loggedIn ? true : usesClaude ? false : "warn", "Claude", auth.loggedIn ? `logged in with ${auth.authMethod ?? "an unknown method"}` : "not logged in", auth.loggedIn ? undefined : "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`.");

  const deps = (await Bun.file(new URL("../../package.json", import.meta.url)).json()).dependencies;
  const adapter = Bun.file(new URL("../../node_modules/@agentclientprotocol/claude-agent-acp/package.json", import.meta.url));
  if (await adapter.exists()) add(true, "ACP adapter", `claude-agent-acp ${(await adapter.json()).version} (wants ${deps["@agentclientprotocol/claude-agent-acp"]})`);
  else add(false, "adapter", "claude-agent-acp isn't installed. Run `bun install` in Ratchet's folder.");

  // Codex is optional, so a missing adapter or login only fails the check when the workflow uses it.
  const usesCodex = roles.some((r) => r.ref.agent === "codex") || /agent:\s*["']?codex\b/.test((await Bun.file(join(repo, ".ratchet/workflow.yaml")).text().catch(() => "")));
  const codexPin = deps["@agentclientprotocol/codex-acp"];
  const codexAdapter = Bun.file(new URL("../../node_modules/@agentclientprotocol/codex-acp/package.json", import.meta.url));
  const missing = usesCodex ? false : "warn";
  if (!codexPin) add(missing, "Codex adapter", "codex-acp isn't pinned in Ratchet's package.json", "Run `bun add @agentclientprotocol/codex-acp` in Ratchet's folder.");
  else if (!(await codexAdapter.exists())) add(missing, "Codex adapter", "codex-acp isn't installed", "Run `bun install` in Ratchet's folder.");
  else {
    const loggedIn = !!(process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) || (await Bun.file(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")).exists());
    add(loggedIn ? true : missing, "Codex", `codex-acp ${(await codexAdapter.json()).version} (wants ${codexPin}) · ${loggedIn ? "login found" : "no login found"}`,
      loggedIn ? undefined : "Run `codex login` or set CODEX_API_KEY. Ratchet never signs in for you.");
  }

  // Each role's agent, model and effort, and whether the agent offers what the role needs: a mode option for Codex, the model and the effort.
  // A role with an unknown agent has nothing to probe. It fails under Config below.
  roles = roles.filter((r) => isAgent(r.ref.agent));
  if (roles.length) {
    const found = new Map<AgentKind, OfferedOption[] | Error>();
    // Whether each agent takes pasted images. A probe that only lists options says nothing about it.
    const images = new Map<AgentKind, boolean>();
    // Which MCP transports each agent takes, when the probe says.
    const mcp = new Map<AgentKind, { http: boolean; stdio: boolean }>();
    if (probe) for (const kind of new Set(roles.map((r) => r.ref.agent))) {
      const got = await probe(kind).catch((e) => (e instanceof Error ? e : new Error(String(e))));
      if (got instanceof Error || Array.isArray(got)) found.set(kind, got);
      else { found.set(kind, got.options); images.set(kind, got.images); if (got.mcp) mcp.set(kind, got.mcp); }
    }
    for (const { label, ref, access } of roles) {
      const shown = `${ref.agent}${ref.model ? " " + ref.model : ""}${ref.effort ? ", effort " + ref.effort : ""}`;
      const offered = found.get(ref.agent);
      if (!probe) { add(true, label, `${shown} · not probed`); continue; }
      if (offered instanceof Error) { add("warn", label, `${shown} · couldn't start ${ref.agent} to check it`, offered.message.split("\n")[0]); continue; }
      const values = (id: string) => offered?.find((o) => o.id === id)?.values;
      const problems: string[] = [];
      const modes = values("mode");
      // Claude is kept in bounds by Ratchet's hook. Codex has only its sandbox mode, so a Codex without the mode can't run the role at all.
      if (ref.agent === "codex") {
        if (!modes) problems.push("It offers no mode option, so Ratchet can't make it read-only or keep it in its worktree, and refuses to start it.");
        else if (!modes.includes(access)) problems.push(`Its modes (${modes.join(", ")}) don't include ${access}.`);
      }
      const models = values("model");
      if (ref.model && models && !models.includes(ref.model)) problems.push(`It doesn't offer the model ${ref.model}. Its models: ${models.join(", ")}.`);
      if (ref.effort) {
        const efforts = values(ref.agent === "codex" ? "reasoning_effort" : "effort");
        if (!efforts) problems.push("It offers no effort option.");
        else if (!efforts.includes(ref.effort)) problems.push(`It doesn't offer the effort ${ref.effort}. Its efforts: ${efforts.join(", ")}.`);
      }
      const kept = ref.agent === "codex" ? `sandbox mode ${access}` : "Ratchet's hook";
      add(!problems.length, label, `${shown} · ${access === "read-only" ? "read-only" : "edits its worktree"}, kept by ${kept}`, problems.join(" ") || undefined);
    }
    // Whether the orchestrator keeps its agent's own MCP servers. An agent that can't never starts with the setting on.
    if (orchestrator && isAgent(orchestrator.agent)) {
      const on = orchestrator.agentMcpServers === true;
      const ok = !on || keepsAgentMcp(orchestrator.agent);
      add(ok, "Agent MCP", `${on ? "on" : "off"} · the orchestrator keeping its agent's own MCP servers`,
        ok ? undefined : `${orchestrator.agent} can't keep its own MCP servers. Set orchestrator.agentMcpServers to false, or switch the orchestrator's agent.`);
    }
    // Ratchet's own tools, such as submit_*, reach an agent over http, so an agent without it can't hand anything in. stdio is only for the user's own MCP servers.
    for (const [kind, caps] of mcp) {
      if (!caps.http) add(false, `MCP (${kind})`, "doesn't take MCP servers over http", `Ratchet's own tools (submit_*) reach ${kind} over http, so it can't hand in work. Update its adapter, or use another agent.`);
      else if (!caps.stdio) add("warn", `MCP (${kind})`, "takes MCP servers over http, not stdio", `Ratchet's own tools work. Your own stdio MCP servers won't start in a ${kind} session.`);
      else add(true, `MCP (${kind})`, "takes MCP servers over http and stdio");
    }
    // Pasted images go to the orchestrator and the spec agent. An agent that can't take them is a warning: messages with images are refused, the rest works.
    for (const [kind, takes] of images) {
      if (takes) add(true, `Images (${kind})`, "takes pasted images");
      else add("warn", `Images (${kind})`, "can't take pasted images", `Messages with an [Image N] to ${kind} are refused. Text messages work as before.`);
    }
  }

  group = "Config";
  if (keepAwake !== undefined) {
    const unable = keepAwake && !awake;
    add(unable ? "warn" : true, "Keep awake", !keepAwake ? "off · the machine may sleep while a task works" : unable ? "on · Ratchet can't keep this machine awake" : "on · keeping the Mac awake while a task works",
      unable ? "It needs macOS and caffeinate. Tasks run as usual, but the machine may sleep." : undefined);
  }
  const problems = await checkConfig(repo, home);
  const wf = Bun.file(join(repo, ".ratchet/workflow.yaml"));
  let y: any = {};
  let invalid: string | undefined;
  try { y = parse(await wf.text().catch(() => "")) ?? {}; } catch (e) { invalid = String(e instanceof Error ? e.message : e).split("\n")[0]; }
  // Read as loadWorkflow does: stages.merge, else a top-level merge.
  const merge = y.stages?.merge ?? y.merge ?? {};
  // Merging is off at maxRisk none, and merge.required names the checks itself, so GitHub's list only matters otherwise.
  if (!origin && merge.maxRisk && merge.maxRisk !== "none" && !merge.required && !merge.withoutChecks) {
    const base = await defaultBranch(repo).catch((e: Error) => e);
    const required = base instanceof Error ? undefined : await forge.required(repo, base);
    if (base instanceof Error) add("warn", "Required checks", "can't read GitHub's required checks", base.message);
    else if (!required) add("warn", "Required checks", `can't read GitHub's required checks for ${base} (no permission, no branch protection, or gh isn't logged in)`,
      "Until it can, the merge gate holds every PR for you. Name the checks in merge.required, set merge.withoutChecks: true for a repo with no CI, or fix gh access.");
    else if (!required.length) add("warn", "Required checks", `${base} has no required checks on GitHub`, "The merge gate holds every PR for you. Name the checks in merge.required, require one in the repo's rules, or set merge.withoutChecks: true.");
  }
  const labelOf = (file: string) => (file.endsWith(".yaml") ? "Workflow" : "Settings");
  if (!(await wf.exists())) add("warn", "workflow", "No .ratchet/workflow.yaml, so Ratchet uses its defaults. Run `ratchet init` to write one.");
  else if (invalid) add(false, "Workflow", "isn't valid YAML", invalid);
  else if (!problems.lifecycle.length && !problems.unknownAgents.some((p) => labelOf(p.file) === "Workflow")) add(true, "Workflow", ".ratchet/workflow.yaml");
  for (const p of problems.lifecycle) add(false, labelOf(p.file), p.message, "Ratchet won't launch until this is fixed.");
  for (const p of problems.unknownAgents) add(false, labelOf(p.file), p.message, `Claude and Codex can do any job. Not ${p.agent}.`);
  for (const p of problems.skipped) add("warn", labelOf(p.file), p.message);
  if (!invalid && !commitsProblems(y.commits).length) {
    const commits = commitsOf(y.commits);
    add(true, "Commits", `e.g. ${taskMessage({ id: "T7", title: "Series 2: add a --json flag", ...(commits.scopes[0] ? { scope: commits.scopes[0] } : {}) }, commits)}`);
  }
  const cfg = Bun.file(join(repo, ".ratchet/config.json"));
  if (await cfg.exists()) {
    try { JSON.parse(await cfg.text()); add(true, "Settings", ".ratchet/config.json"); }
    catch (e) { add(false, "Settings", ".ratchet/config.json isn't valid JSON", String(e instanceof Error ? e.message : e)); }
  }
  // A bad autonomy or lifecycle is a ✗ line above. The switches below would only guess at a level that didn't load.
  if (!invalid && !problems.lifecycle.length) await autonomyLines(repo, home, y, add);
  return checks;
}

const TEAM_CONFIG = ".ratchet/config.json", MY_CONFIG = "~/.config/ratchet/config.json";

/** The autonomy level and where it came from, then each switch the level sets, with its value and its source (ADR 0024). */
async function autonomyLines(repo: string, home: string, y: any, add: (ok: Check["ok"], label: string, detail: string, fix?: string) => void) {
  const json = async (path: string): Promise<any> => { const t = await Bun.file(path).text().catch(() => ""); return t ? (JSON.parse(t) ?? {}) : {}; };
  let team: any, mine: any, w: Workflow, settings: Settings;
  try {
    team = await json(join(repo, TEAM_CONFIG));
    mine = await json(join(home, ".config/ratchet/config.json"));
    w = await loadWorkflow(repo, home);
    settings = await loadSettings(repo, home);
  } catch { return; }
  const raw = mine.autonomy ?? team.autonomy;
  if (raw !== undefined && raw !== null && !isAutonomy(raw)) return;
  const level = autonomyOf(team, mine);
  const levelSource = `autonomy ${level}`;
  const from = raw === undefined || raw === null ? "the default" : mine.autonomy !== undefined && mine.autonomy !== null ? MY_CONFIG : TEAM_CONFIG;
  add(true, "Autonomy", `${level} · from ${from}`);
  const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
  const line = (label: string, value: unknown, written: string | undefined) => {
    const shown = Array.isArray(value) ? (value.length ? JSON.stringify(value) : "none") : value === undefined ? "no limit" : String(value);
    add(true, label, `${shown} · ${written ?? levelSource}`);
  };

  // advance, one per stage. A written lifecycle: names advance on any stage. stages: names it on the spec only.
  const written = Array.isArray(y.lifecycle) ? y.lifecycle.filter((s: any) => isKind(s?.kind)) : undefined;
  w.lifecycle.forEach((s, i) => {
    if (s.kind === "merge") return;
    const own = written ? written[i]?.advance !== undefined : s.kind === "spec" && y.stages?.spec?.advance !== undefined;
    line(`${s.name} advance`, s.advance ?? "approve", own ? ".ratchet/workflow.yaml" : undefined);
  });

  // merge, key by key.
  if (w.merge.problem) add("warn", "merge", w.merge.problem, "Merging is off until this is fixed.");
  else {
    const entry = written ? written.find((s: any) => s.kind === "merge") : y.stages?.merge ?? y.merge;
    const own = obj(entry);
    for (const key of ["maxRisk", "protect", "maxLines", "maxFiles", "perRun", "cooldown", "required", "withoutChecks", "checkRetries"] as const) {
      const value = key === "required" ? (w.merge.required ?? "GitHub's required checks") : w.merge[key];
      // maxRisk written empty is none, the level's value never.
      line(`merge.${key}`, value, key in own && (own[key] !== undefined || key === "maxRisk") ? ".ratchet/workflow.yaml" : undefined);
    }
  }

  // orchestrator switches come from the config files, the personal one winning.
  for (const key of ["foundIssues", "reviewNits"] as const) {
    const file = mine.orchestrator?.[key] !== undefined ? MY_CONFIG : team.orchestrator?.[key] !== undefined ? TEAM_CONFIG : undefined;
    line(`orchestrator.${key}`, settings.orchestrator[key], file);
  }
  line("owned.autoWiden", w.owned.autoWiden, y.owned?.autoWiden !== undefined ? ".ratchet/workflow.yaml" : undefined);
}

/** Prints like other CLIs' doctors: grouped checks, coloured marks, a fix under anything wrong, then a summary. */
export function formatChecks(checks: Check[], opts: { colour: boolean; repo: string }): string {
  const c = (code: number, s: string) => (opts.colour ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = (s: string) => c(32, s), yellow = (s: string) => c(33, s), red = (s: string) => c(31, s), dim = (s: string) => c(2, s), bold = (s: string) => c(1, s);
  const mark = (k: Check) => (k.ok === true ? green("✓") : k.ok === "warn" ? yellow("!") : red("✗"));
  const width = Math.max(...checks.map((k) => k.label.length)) + 2;
  const lines = [`${bold("Ratchet doctor")} ${dim(opts.repo)}`];
  for (const group of ["Repo", "Agents", "Config"] as const) {
    const inGroup = checks.filter((k) => k.group === group);
    if (!inGroup.length) continue;
    lines.push("", bold(group));
    for (const k of inGroup) {
      lines.push(`  ${mark(k)} ${k.label.padEnd(width)}${dim(k.detail)}`);
      if (k.fix) lines.push(`    ${" ".repeat(width)}${k.ok === "warn" ? yellow("→") : red("→")} ${k.fix}`);
    }
  }
  const problems = checks.filter((k) => k.ok === false).length;
  const warnings = checks.filter((k) => k.ok === "warn").length;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  lines.push("", problems ? red(`✗ ${plural(problems, "problem")}${warnings ? ", " + plural(warnings, "warning") : ""}. Fix the problems before running Ratchet.`)
    : warnings ? yellow(`! No problems, ${plural(warnings, "warning")}. Ratchet will run.`)
    : green("✓ No problems. Ratchet is ready."));
  return lines.join("\n");
}

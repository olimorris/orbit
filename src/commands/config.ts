import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type { AgentKind } from "../acp/session.ts";
import { autonomyOf } from "../config/autonomy.ts";
import { isKind } from "../config/lifecycle.ts";
import { checkConfig, isAgent, loadSettings, loadWorkflow } from "../config/workflow.ts";
import { taskMessage } from "../tasks/git.ts";
import { rolesOf, type Probe, type Role } from "./doctor.ts";

/** One line of `ratchet config`: a value and where it came from. A row with no value is a heading for the indented rows after it. */
export type Row = { label: string; value?: string; source?: string; indent?: boolean };
export type Group = { title: string; rows: Row[] };
export type ConfigReport = { ok: true; groups: Group[] } | { ok: false; error: string };

const DEFAULT = "the default", REPO_WORKFLOW = ".ratchet/workflow.yaml", REPO_CONFIG = ".ratchet/config.json", MY_CONFIG = "~/.config/ratchet/config.json";

const readJson = async (path: string, shown: string): Promise<any> => {
  const text = await Bun.file(path).text().catch(() => "");
  try { return text ? (JSON.parse(text) ?? {}) : {}; } catch (e) { throw new Error(`${shown}: ${e instanceof Error ? e.message : e}`); }
};
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const show = (value: unknown): string =>
  Array.isArray(value) ? (value.length ? value.join(", ") : "none") : value === undefined ? "no limit" : typeof value === "boolean" ? (value ? "on" : "off") : String(value);

/**
 * The settings Ratchet will use once the defaults, the autonomy level and both config files are merged, each with where it
 * came from. It reads files and probes each agent once for image support. It writes nothing.
 */
export async function configReport(repo: string, probe?: Probe, home = homedir()): Promise<ConfigReport> {
  try {
    const team = await readJson(join(repo, REPO_CONFIG), REPO_CONFIG);
    const mine = await readJson(join(home, ".config/ratchet/config.json"), MY_CONFIG);
    const text = await Bun.file(join(repo, REPO_WORKFLOW)).text().catch(() => "");
    const y = obj(text ? parse(text) : {});
    const problems = await checkConfig(repo, home);
    const stops = [...problems.unknownAgents, ...problems.lifecycle];
    if (stops.length) return { ok: false, error: `${stops.map((p) => p.message).join(" ")}\nRatchet won't launch until this is fixed. Run \`ratchet doctor\` to see what's wrong.` };
    const w = await loadWorkflow(repo, home);
    const settings = await loadSettings(repo, home);
    const level = autonomyOf(team, mine);
    const byLevel = `autonomy ${level}`;

    /** The personal file, else the repo's, whichever holds the value Ratchet uses. Else the fallback. */
    const fromFiles = (get: (c: any) => unknown, value: unknown, fallback = DEFAULT) => {
      const same = (v: unknown) => v !== undefined && v !== null && JSON.stringify(v) === JSON.stringify(value);
      return same(get(mine)) ? MY_CONFIG : same(get(team)) ? REPO_CONFIG : fallback;
    };
    const row = (label: string, value: unknown, source: string): Row => ({ label, value: show(value), source });

    // Roles. The agent comes from the role's own entry, else defaultAgent, else claude.
    const roles = rolesOf(w, settings).filter((r) => isAgent(r.ref.agent));
    const images = new Map<AgentKind, string>();
    for (const kind of new Set(roles.map((r) => r.ref.agent))) {
      const got = probe ? await probe(kind).catch(() => undefined) : undefined;
      images.set(kind, got && !Array.isArray(got) ? (got.images ? "takes pasted images" : "can't take pasted images") : "unknown");
    }
    const node = (r: Role) => {
      let at = r.at ?? [];
      // A lifecycle: list holds the stages the flat settings came from.
      if (at[0] === "stages" && Array.isArray(y.lifecycle)) {
        const list = y.lifecycle as any[];
        const find = (kind: string, name?: string) => list.findIndex((s) => isKind(s?.kind) && s.kind === kind && (name === undefined || (s.name ?? s.kind) === name));
        const named = at[1] === "build" && (at[2] === "research" || at[2] === "design");
        const i = named ? find("report", at[2] as string) : find(at[1] as string);
        at = i < 0 ? [] : ["lifecycle", i, ...at.slice(named || at[1] === "build" ? 3 : 2)];
      }
      return at.reduce<any>((n, k) => n?.[k], r.at?.[0] === "orchestrator" ? undefined : y);
    };
    const roleRows: Row[] = [];
    for (const r of roles) {
      const written = (field: "agent" | "model" | "effort") => node(r)?.[field] !== undefined && r.at?.[0] !== "orchestrator";
      const source = (field: "agent" | "model" | "effort") => {
        const value = r.ref[field];
        if (written(field)) return REPO_WORKFLOW;
        const own = r.at?.[0] === "orchestrator" ? fromFiles((c) => obj(c.orchestrator)[field], value, "") : "";
        if (own) return own;
        return field === "agent" ? fromFiles((c) => c.defaultAgent, value) : DEFAULT;
      };
      roleRows.push({ label: r.label });
      for (const field of ["agent", "model", "effort"] as const) roleRows.push({ label: field, value: r.ref[field] ?? "the agent's own", source: source(field), indent: true });
      roleRows.push({ label: "images", value: images.get(r.ref.agent) ?? "unknown", source: "the agent", indent: true });
    }

    // Autonomy: the level, then each switch it sets.
    const levelFrom = mine.autonomy !== undefined && mine.autonomy !== null ? MY_CONFIG : team.autonomy !== undefined && team.autonomy !== null ? REPO_CONFIG : DEFAULT;
    const autonomy: Row[] = [row("level", level, levelFrom)];
    const wroteList = Array.isArray(y.lifecycle) ? y.lifecycle.filter((s: any) => isKind(s?.kind)) : undefined;
    const named = y.lifecycles !== undefined ? obj(y.lifecycles)[w.defaultLifecycle ?? ""]?.stages : undefined;
    const written: any[] | undefined = wroteList ?? (Array.isArray(named) ? named.filter((s: any) => isKind(s?.kind)) : undefined);
    w.lifecycle.forEach((s, i) => {
      if (s.kind === "merge") return;
      const own = written ? written[i]?.advance !== undefined : s.kind === "spec" && y.stages?.spec?.advance !== undefined;
      autonomy.push(row(`${s.name} advance`, s.advance ?? "approve", own ? REPO_WORKFLOW : byLevel));
    });
    for (const key of ["foundIssues", "reviewNits"] as const)
      autonomy.push(row(`orchestrator.${key}`, settings.orchestrator[key], fromFiles((c) => obj(c.orchestrator)[key], settings.orchestrator[key], byLevel)));
    autonomy.push(row("owned.autoWiden", w.owned.autoWiden, y.owned?.autoWiden !== undefined ? REPO_WORKFLOW : byLevel));

    // Lifecycles, each stage by name in order.
    const lifecycles: Row[] = [];
    const stagesOf = (stages: { name: string }[]) => stages.map((s) => s.name).join(" → ");
    if (w.lifecycles) {
      for (const [name, l] of Object.entries(w.lifecycles)) lifecycles.push(row(name, stagesOf(l.stages), REPO_WORKFLOW));
      lifecycles.push(row("default", w.defaultLifecycle, REPO_WORKFLOW));
    } else {
      const own = y.lifecycle !== undefined || y.stages?.build?.research !== undefined || y.stages?.build?.design !== undefined;
      lifecycles.push(row("lifecycle", stagesOf(w.lifecycle), own ? REPO_WORKFLOW : DEFAULT));
    }

    // Merge policy, key by key. The level sets some keys. The rest are the defaults.
    const merge: Row[] = [];
    if (w.merge.problem) merge.push(row("merge", `off - ${w.merge.problem}`, REPO_WORKFLOW));
    else {
      const entry = written ? written.find((s: any) => s.kind === "merge") : y.stages?.merge ?? y.merge;
      const own = obj(entry);
      for (const key of ["maxRisk", "protect", "maxLines", "maxFiles", "perRun", "cooldown", "required", "withoutChecks", "checkRetries"] as const) {
        const value = key === "required" ? (w.merge.required ?? "GitHub's required checks") : w.merge[key];
        const set = ["maxRisk", "protect", "maxLines", "maxFiles", "perRun"].includes(key);
        // maxRisk written empty is none, the level's value never.
        merge.push(row(key, value, key in own && (own[key] !== undefined || key === "maxRisk") ? REPO_WORKFLOW : set ? byLevel : DEFAULT));
      }
    }

    const fmt = w.commits;
    const from = y.commits !== undefined ? REPO_WORKFLOW : DEFAULT;
    const sample = taskMessage({ id: "T7", title: "Series 2: add a --json flag", ...(fmt.scopes[0] ? { scope: fmt.scopes[0] } : {}) }, fmt);
    const commits: Row[] = [row("format", fmt.format, from), row("types", fmt.types, from), row("scopes", fmt.scopes.length ? fmt.scopes : "any", from), row("example", sample, from)];

    const other: Row[] = [
      row("keep awake", settings.keepAwake, fromFiles((c) => c.keepAwake, settings.keepAwake)),
      row("agent MCP servers", settings.orchestrator.agentMcpServers === true, fromFiles((c) => obj(c.orchestrator).agentMcpServers, settings.orchestrator.agentMcpServers === true)),
    ];
    for (const s of settings.orchestrator.mcpServers ?? []) {
      const inMine = (Array.isArray(mine.orchestrator?.mcpServers) ? mine.orchestrator.mcpServers : []).some((m: any) => m?.name === s.name);
      other.push(row(`MCP server ${s.name}`, "url" in s && s.url ? "url" : "command", inMine ? MY_CONFIG : REPO_CONFIG));
    }
    other.push(
      row("workers.max", settings.workers.max, fromFiles((c) => obj(c.workers).max, settings.workers.max)),
      row("budget.task", settings.budget.task, fromFiles((c) => obj(c.budget).task, settings.budget.task)),
      row("budget.run", settings.budget.run, fromFiles((c) => obj(c.budget).run, settings.budget.run)),
      row("checks.minutes", settings.checks.minutes, fromFiles((c) => obj(c.checks).minutes, settings.checks.minutes)),
      row("checks.concurrency", settings.checks.concurrency, fromFiles((c) => obj(c.checks).concurrency, settings.checks.concurrency)),
      row("roadmap", settings.roadmap, fromFiles((c) => c.roadmap, settings.roadmap)),
      row("adr", settings.adr, fromFiles((c) => c.adr, settings.adr)),
      row("review.maxReviews", w.maxReviews, y.stages?.review?.maxReviews !== undefined ? REPO_WORKFLOW : DEFAULT),
      row("done.checkRetries", w.done.checkRetries, y.done?.checkRetries !== undefined ? REPO_WORKFLOW : DEFAULT),
      row("shared", w.shared, y.shared !== undefined ? REPO_WORKFLOW : DEFAULT),
    );

    return {
      ok: true,
      groups: [
        { title: "Roles", rows: roleRows },
        { title: "Autonomy", rows: autonomy },
        { title: "Lifecycles", rows: lifecycles },
        { title: "Merge policy", rows: merge },
        { title: "Commit format", rows: commits },
        { title: "Other settings", rows: other },
      ],
    };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `Ratchet can't read its config: ${why}\nRun \`ratchet doctor\` to see what's wrong.` };
  }
}

/** Grouped rows, each value followed by where it came from. */
export function formatConfig(groups: Group[], opts: { colour: boolean; repo: string }): string {
  const c = (code: number, s: string) => (opts.colour ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines = [`${c(1, "Ratchet config")} ${c(2, opts.repo)}`];
  for (const g of groups) {
    lines.push("", c(1, g.title));
    const pad = Math.max(...g.rows.map((r) => r.label.length + (r.indent ? 2 : 0))) + 2;
    const width = Math.max(...g.rows.map((r) => (r.value ?? "").length)) + 2;
    for (const r of g.rows) {
      if (r.value === undefined) { lines.push(`  ${r.label}`); continue; }
      const label = `${r.indent ? "    " : "  "}${r.label}`.padEnd(pad + 2);
      lines.push(`${label}${r.value.padEnd(width)}${c(2, r.source ?? "")}`.trimEnd());
    }
  }
  return lines.join("\n");
}

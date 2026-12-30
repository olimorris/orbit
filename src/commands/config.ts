import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { DEFAULT_AGENT } from "../acp/agents.ts";
import { readAddedAgents } from "../config/added-agents.ts";
import { autonomyOf, autonomyTable } from "../config/autonomy.ts";
import { isKind, isMap, type Stage } from "../config/lifecycle.ts";
import {
  FILES,
  resolve,
  SETTINGS,
  settingNames,
  type Setting,
  type SettingName,
  type Source,
} from "../config/settings.ts";
import {
  checkConfig,
  loadSettings,
  loadWorkflow,
  mergeModels,
  mergePlugins,
  mergeRoleServers,
  mergeServers,
  mergeSkills,
  type ProofConfig,
} from "../config/workflow.ts";
import type { MergeConfig } from "../merge/gate.ts";
import { taskMessage } from "../tasks/git.ts";
import { rolesOf, withoutReviewBlocks, type Role } from "./doctor.ts";

/** One line of `orbit config`: a value and where it came from. A row with no value is a heading for the indented rows after it. */
export type Row = { label: string; value?: string; source?: string; indent?: boolean };
export type Group = { title: string; rows: Row[] };
/** One stage of the drawing: its name, who runs it, what passes it and who moves it on. */
export type DrawnStage = {
  name: string;
  kind: string;
  who: string[];
  checks: number;
  maxReviews?: number;
  moves: string;
};
export type Drawn = { name?: string; isDefault: boolean; stages: DrawnStage[] };
export type ConfigReport =
  { ok: true; groups: Group[]; drawing: Drawn[]; reading: string[] } | { ok: false; error: string };

const who = (r: { agent: string; model?: string }) => (r.model ? `${r.agent}/${r.model}` : r.agent);
const MOVES = { auto: "auto", approve: "you approve", delegate: "orchestrator decides" } as const;
/** What passes a stage: for a build stage, `done.checks` plus its own, each command once. */
const checksOf = (s: Stage, done: string[]): number =>
  s.kind === "merge" ? 0 : s.kind === "build" ? new Set([...done, ...s.checks]).size : s.checks.length;
const plural = (n: number) => `${n} ${n === 1 ? "check" : "checks"}`;
const drawStage =
  (done: string[]) =>
  (s: Stage): DrawnStage =>
    s.kind === "merge"
      ? {
          name: s.name,
          kind: s.kind,
          who: ["merge gate"],
          checks: 0,
          moves: s.policy.problem || s.policy.maxRisk === "none" ? "you merge" : "auto or you",
        }
      : s.kind === "review"
        ? {
            name: s.name,
            kind: s.kind,
            who: [`${s.reviewers.length} ${s.reviewers.length === 1 ? "reviewer" : "reviewers"}`],
            checks: checksOf(s, done),
            maxReviews: s.maxReviews,
            moves: MOVES[s.advance ?? "approve"],
          }
        : {
            name: s.name,
            kind: s.kind,
            who: [who(s)],
            checks: checksOf(s, done),
            moves: MOVES[s.advance ?? "approve"],
          };

/** The config in plain sentences, written by code from the resolved settings. */
function readingOf(stages: Stage[], merge: MergeConfig, done: string[], named?: string, proof?: ProofConfig): string[] {
  const out: string[] = [];
  if (named) out.push(`This reads the default lifecycle, ${named}.`);
  const spec = stages.find((s) => s.kind === "spec");
  const adv = spec && spec.kind !== "merge" ? (spec.advance ?? "approve") : "approve";
  out.push(
    adv === "auto"
      ? "Specs go ahead without approval."
      : adv === "delegate"
        ? "The orchestrator may approve specs for you."
        : "You approve every spec.",
  );
  for (const s of stages) {
    const n = checksOf(s, done);
    if (n)
      out.push(
        s.kind === "build"
          ? `Each ${s.name} must pass ${plural(n)} before review.`
          : `${s.name} must pass ${plural(n)}.`,
      );
  }
  const review = stages.find((s) => s.kind === "review");
  if (review?.kind === "review")
    out.push(
      `${review.reviewers.length} ${review.reviewers.length === 1 ? "reviewer judges" : "reviewers judge"} each task, in at most ${review.maxReviews} review ${review.maxReviews === 1 ? "round" : "rounds"}.`,
    );
  if (merge.problem) out.push("Merging is off, so you merge every PR.");
  else if (merge.maxRisk === "none") {
    out.push("You merge every PR.");
    if (merge.withoutReview)
      out.push(
        `merge.withoutReview has no effect${review ? ", because the lifecycle has a review stage and" : ", because"} maxRisk is none.`,
      );
  } else {
    const limits = [`its risk is ${merge.maxRisk} or lower`];
    if (merge.maxLines !== undefined) limits.push(`it changes at most ${merge.maxLines} lines`);
    if (merge.maxFiles !== undefined) limits.push(`it changes at most ${merge.maxFiles} files`);
    const req = merge.required;
    const checks = !req
      ? "GitHub's required checks passing"
      : !req.length
        ? "no checks required"
        : req.length <= 3
          ? `${req.join(", ")} passing`
          : `${req.length} required checks passing`;
    out.push(`A PR merges by itself when ${limits.join(" and ")}, with ${checks}. Any other PR waits for you.`);
    if (merge.withoutReview && !review)
      out.push("With no review stage, a PR counts as medium risk and can merge with no reviewer.");
    if (withoutReviewBlocks(stages, merge)?.review)
      out.push("merge.withoutReview has no effect, because the lifecycle has a review stage.");
    if (merge.protect.length)
      out.push(
        `PRs that touch ${merge.protect.length} protected ${merge.protect.length === 1 ? "path" : "paths"} wait for you.`,
      );
  }
  const bot = merge.reviewBot;
  if (bot)
    out.push(
      `Each PR waits for the review bot's check, ${bot.check}. If it fails, the bot's comments go back to the worker, up to ${bot.rounds} ${bot.rounds === 1 ? "time" : "times"} a task.`,
    );
  out.push(
    proof
      ? `Red-green proof is on: each new or changed test (${proof.testFiles.join(", ")}) must fail on the base commit and pass on the branch, using \`${proof.command}\`. ${proof.exemptCommitTypes.length ? `Commit types ${proof.exemptCommitTypes.join(", ")} skip it.` : "No commit type skips it."}`
      : "Red-green proof is off.",
  );
  out.push("Run `orbit config --verbose` for every setting and where it came from.");
  return out;
}

const DEFAULT = "the default",
  { workflow: REPO_WORKFLOW, team: REPO_CONFIG, mine: MY_CONFIG } = FILES;
/** Simple settings whose row has a name of its own. */
const LABELS: Partial<Record<SettingName, string>> = { keepAwake: "keep awake" };

const readJson = async (path: string, shown: string): Promise<any> => {
  const text = await Bun.file(path)
    .text()
    .catch(() => "");
  try {
    return text ? (JSON.parse(text) ?? {}) : {};
  } catch (e) {
    throw new Error(`${shown}: ${e instanceof Error ? e.message : e}`);
  }
};
const obj = (v: unknown): Record<string, any> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
const isSet = (v: unknown) => v !== undefined && v !== null;
const show = (value: unknown): string =>
  Array.isArray(value)
    ? value.length
      ? value.join(", ")
      : "none"
    : value === undefined || value === null
      ? "no limit"
      : typeof value === "boolean"
        ? value
          ? "on"
          : "off"
        : String(value);

/**
 * The settings Orbit will use once the defaults, the autonomy level and both config files are merged, each with where it
 * came from. It also draws the lifecycles and reads the config in plain sentences. It reads files and writes nothing.
 * editor is the shell's $EDITOR.
 */
export async function configReport(repo: string, home = homedir(), editor = process.env.EDITOR): Promise<ConfigReport> {
  try {
    const team = await readJson(join(repo, REPO_CONFIG), REPO_CONFIG);
    const mine = await readJson(join(home, ".config/orbit/config.json"), MY_CONFIG);
    const text = await Bun.file(join(repo, REPO_WORKFLOW))
      .text()
      .catch(() => "");
    const y = obj(text ? parse(text) : {});
    const problems = await checkConfig(repo, home);
    const stops = [...problems.unknownAgents, ...problems.lifecycle];
    if (stops.length)
      return {
        ok: false,
        error: `${stops.map((p) => p.message).join(" ")}\nOrbit won't launch until this is fixed. Run \`orbit doctor\` to see what's wrong.`,
      };
    const w = await loadWorkflow(repo, home);
    const settings = await loadSettings(repo, home);
    const level = autonomyOf(team, mine);
    const byLevel = `autonomy ${level}`;

    /** The personal file, else the repo's, whichever holds the value Orbit uses. Else the fallback. */
    const fromFiles = (get: (c: any) => unknown, value: unknown, fallback = DEFAULT) => {
      const same = (v: unknown) => isSet(v) && JSON.stringify(v) === JSON.stringify(value);
      return same(get(mine)) ? MY_CONFIG : same(get(team)) ? REPO_CONFIG : fallback;
    };
    // A value over several lines, such as a hook's script, still takes one row.
    const row = (label: string, value: unknown, source: string): Row => ({
      label,
      value: show(value)
        .trim()
        .replace(/\s*\n\s*/g, "; "),
      source,
    });
    const sources: Record<Source, string> = {
      ...FILES,
      level: byLevel,
      $EDITOR: "$EDITOR",
      default: DEFAULT,
      bad: "used for a bad value",
    };
    /** The rows of the simple settings, each as Orbit resolves it. */
    const simple = (names: SettingName[]) =>
      names.map((name) => {
        const { value, from } = resolve(name, { workflow: y, team, mine }, { level: autonomyTable[level], editor });
        const { show: own }: Setting<any> = SETTINGS[name];
        return row(LABELS[name] ?? name, own ? own(value) : value, sources[from]);
      });
    const setByLevel = (name: SettingName) => (SETTINGS[name] as Setting<any>).defaultFrom === "level";

    // Roles. The agent comes from the role's own entry, else defaultAgent, else claude.
    const roles = rolesOf(w, settings);
    /** The key of a role written in config.json, not workflow.yaml. */
    const configKey = (r: Role) => (r.at?.[0] === "orchestrator" || r.at?.[0] === "helper" ? r.at[0] : undefined);
    const node = (r: Role) => {
      let at = r.at ?? [];
      // A lifecycle: list holds the stages the flat settings came from.
      if (at[0] === "stages" && Array.isArray(y.lifecycle)) {
        const list = y.lifecycle as any[];
        const find = (kind: string, name?: string) =>
          list.findIndex(
            (s) => isKind(s?.kind) && s.kind === kind && (name === undefined || (s.name ?? s.kind) === name),
          );
        const named = at[1] === "build" && (at[2] === "research" || at[2] === "design");
        const i = named ? find("report", at[2] as string) : find(at[1] as string);
        at = i < 0 ? [] : ["lifecycle", i, ...at.slice(named || at[1] === "build" ? 3 : 2)];
      }
      return at.reduce<any>((n, k) => n?.[k], configKey(r) ? undefined : y);
    };
    const roleRows: Row[] = [];
    for (const r of roles) {
      const written = (field: "agent" | "model" | "effort") =>
        !configKey(r) && isSet(r.ref[field]) && node(r)?.[field] === r.ref[field];
      const source = (field: "agent" | "model" | "effort") => {
        const value = r.ref[field];
        if (written(field)) return REPO_WORKFLOW;
        const key = configKey(r);
        const own = key ? fromFiles((c) => obj(c[key])[field], value, "") : "";
        if (own) return own;
        return field === "agent" ? fromFiles((c) => c.defaultAgent, value) : DEFAULT;
      };
      roleRows.push({ label: r.label });
      for (const field of ["agent", "model", "effort"] as const)
        roleRows.push({ label: field, value: r.ref[field] ?? "the agent's own", source: source(field), indent: true });
    }

    // Autonomy: the level, then each switch it sets.
    const levelFrom =
      mine.autonomy !== undefined && mine.autonomy !== null
        ? MY_CONFIG
        : team.autonomy !== undefined && team.autonomy !== null
          ? REPO_CONFIG
          : DEFAULT;
    const autonomy: Row[] = [row("level", level, levelFrom)];
    const wroteList = Array.isArray(y.lifecycle) ? y.lifecycle.filter((s: any) => isKind(s?.kind)) : undefined;
    const named = y.lifecycles !== undefined ? obj(y.lifecycles)[w.defaultLifecycle ?? ""]?.stages : undefined;
    const written: any[] | undefined =
      wroteList ?? (Array.isArray(named) ? named.filter((s: any) => isKind(s?.kind)) : undefined);
    w.lifecycle.forEach((s, i) => {
      if (s.kind === "merge") return;
      const own = isSet(written ? written[i]?.advance : s.kind === "spec" ? y.stages?.spec?.advance : undefined);
      autonomy.push(row(`${s.name} advance`, s.advance ?? "approve", own ? REPO_WORKFLOW : byLevel));
    });
    autonomy.push(...simple(settingNames.filter(setByLevel)));

    // Lifecycles, each stage by name in order.
    const lifecycles: Row[] = [];
    const stagesOf = (stages: { name: string }[]) => stages.map((s) => s.name).join(" → ");
    if (w.lifecycles) {
      for (const [name, l] of Object.entries(w.lifecycles))
        lifecycles.push(row(name, stagesOf(l.stages), REPO_WORKFLOW));
      lifecycles.push(row("default", w.defaultLifecycle, REPO_WORKFLOW));
    } else {
      const own =
        y.lifecycle !== undefined || y.stages?.build?.research !== undefined || y.stages?.build?.design !== undefined;
      lifecycles.push(row("lifecycle", stagesOf(w.lifecycle), own ? REPO_WORKFLOW : DEFAULT));
    }
    /** What each stage runs, with the entries it was read from. An entry is missing for what `stages:` can't set. */
    const stageRows = (stages: Stage[], entryOf: (s: Stage, i: number) => any, prefix = "") =>
      stages.forEach((s, i) => {
        if (s.kind === "merge") return;
        const entry = obj(entryOf(s, i)),
          from = (set: boolean) => (set ? REPO_WORKFLOW : DEFAULT),
          label = `${prefix}${s.name}`;
        if (s.kind === "spec")
          lifecycles.push(
            row(`${label} useBriefForSmallTasks`, s.smallTasks ?? true, from(isSet(entry.useBriefForSmallTasks))),
          );
        lifecycles.push(
          row(`${label} checks`, s.checks, from(isSet(entry.checks))),
          row(`${label} instructions`, s.instructions ? "set" : "none", from(!!s.instructions)),
        );
      });
    const kindsOf = (list: unknown) => (Array.isArray(list) ? list.filter((s: any) => isKind(s?.kind)) : []);
    if (w.lifecycles)
      for (const [name, l] of Object.entries(w.lifecycles)) {
        const list = kindsOf(obj(y.lifecycles)[name]?.stages);
        stageRows(l.stages, (_, i) => list[i], `${name}: `);
      }
    else if (wroteList) stageRows(w.lifecycle, (_, i) => wroteList[i]);
    else
      stageRows(w.lifecycle, (s) =>
        s.kind === "spec" ? y.stages?.spec : s.kind === "report" ? y.stages?.build?.[s.name] : undefined,
      );

    // Merge policy, key by key. The level sets some keys. The rest are the defaults.
    const merge: Row[] = [];
    if (w.merge.problem) merge.push(row("merge", `off - ${w.merge.problem}`, REPO_WORKFLOW));
    else {
      const entry = written ? written.find((s: any) => s.kind === "merge") : (y.stages?.merge ?? y.merge);
      const own = obj(entry);
      for (const key of [
        "maxRisk",
        "protect",
        "maxLines",
        "maxFiles",
        "cooldownMinutes",
        "requiredChecks",
        "withoutChecks",
        "withoutReview",
        "checkRetries",
      ] as const) {
        const value =
          key === "requiredChecks"
            ? (w.merge.required ?? "GitHub's required checks")
            : key === "cooldownMinutes"
              ? w.merge.cooldown
              : w.merge[key];
        const set = ["maxRisk", "protect", "maxLines", "maxFiles"].includes(key);
        // maxRisk written empty is none, the level's value never.
        merge.push(
          row(
            key,
            value,
            key in own && (own[key] !== undefined || key === "maxRisk") ? REPO_WORKFLOW : set ? byLevel : DEFAULT,
          ),
        );
      }
      const bot = w.merge.reviewBot;
      if (bot)
        merge.push(
          row("reviewBot.check", bot.check, REPO_WORKFLOW),
          row("reviewBot.login", bot.login, REPO_WORKFLOW),
          row("reviewBot.rounds", bot.rounds, obj(own.reviewBot).rounds !== undefined ? REPO_WORKFLOW : DEFAULT),
        );
    }

    const fmt = w.commits;
    const from = isSet(y.commits) ? REPO_WORKFLOW : DEFAULT;
    /** A block may set some of its keys. */
    const fromKey = (key: string) => (isMap(y.commits) && !isSet(y.commits[key]) ? DEFAULT : from);
    const sample = taskMessage(
      { id: "T7", title: "Series 2: add a --json flag", ...(fmt.scopes[0] ? { scope: fmt.scopes[0] } : {}) },
      fmt,
    );
    const commits: Row[] = [
      row("format", fmt.format, fromKey("format")),
      row("types", fmt.types, fromKey("types")),
      row("scopes", fmt.scopes.length ? fmt.scopes : "any", fromKey("scopes")),
      row("example", sample, from),
    ];

    const defaultAgent = mine.defaultAgent ?? team.defaultAgent ?? DEFAULT_AGENT;
    const told = settings.orchestrator.instructions;
    const other: Row[] = [
      row(
        "defaultAgent",
        defaultAgent,
        fromFiles((c) => c.defaultAgent, defaultAgent),
      ),
      row(
        "orchestrator.instructions",
        told ? "set" : "none",
        !told ? DEFAULT : obj(mine.orchestrator).instructions !== undefined ? MY_CONFIG : REPO_CONFIG,
      ),
      ...simple(settingNames.filter((name) => !setByLevel(name))),
    ];
    const jsonOf = (s: unknown) => JSON.stringify(s);
    for (const s of settings.orchestrator.mcpServers ?? []) {
      // A name in both lists shows once, as the one the orchestrator gets.
      const top = settings.mcpServers?.find((t) => t.name === s.name);
      if (top && jsonOf(settings.allServers?.find((a) => a.name === s.name)) === jsonOf(top)) continue;
      const inMine = mergeServers(mine).some((m) => m.name === s.name);
      other.push(
        row(`MCP server ${s.name}`, "url" in s && s.url ? "url" : "command", inMine ? MY_CONFIG : REPO_CONFIG),
      );
    }
    for (const s of settings.mcpServers ?? []) {
      const legacy = (settings.orchestrator.mcpServers ?? []).some((o) => o.name === s.name);
      if (legacy && jsonOf(settings.allServers?.find((a) => a.name === s.name)) !== jsonOf(s)) continue;
      const inMine = mergeRoleServers([mine], false).some((m) => m.name === s.name);
      other.push(
        row(
          `MCP server ${s.name}`,
          `${"url" in s && s.url ? "url" : "command"}, ${s.roles ? s.roles.join("/") : "every role"}`,
          inMine ? MY_CONFIG : REPO_CONFIG,
        ),
      );
    }
    for (const a of readAddedAgents(mine).agents) {
      const list = (what: string, all?: string[]) => (all?.length ? [`${what} ${all.join(", ")}`] : []);
      other.push(
        row(
          `agent ${a.name}`,
          [
            a.command.join(" "),
            ...list("sites", a.allowedSites),
            ...list("folders", a.writableFolders),
            ...(a.allowLocalPorts ? ["local ports"] : []),
            ...(a.allowSystemCertificateCheck ? ["system certificate check"] : []),
          ].join(" · "),
          MY_CONFIG,
        ),
      );
    }
    for (const r of settings.skills ?? []) {
      const inMine = mergeSkills(mine).some((m) => m.name === r.name);
      other.push(
        row(
          `skill ${r.name}`,
          r.roles ? (r.roles.length ? r.roles.join(", ") : "no role") : "every stage role",
          inMine ? MY_CONFIG : REPO_CONFIG,
        ),
      );
    }
    for (const r of settings.plugins ?? []) {
      const inMine = mergePlugins(mine).some((m) => m.name === r.name);
      other.push(
        row(
          `plugin ${r.name}`,
          r.roles ? (r.roles.length ? r.roles.join(", ") : "no role") : "every stage role",
          inMine ? MY_CONFIG : REPO_CONFIG,
        ),
      );
    }
    const myModels = mergeModels(mine);
    for (const m of settings.modelSkills ?? [])
      other.push(
        row(
          `skills for ${who(m)}`,
          m.skills,
          myModels.some((x) => x.agent === m.agent && x.model === m.model) ? MY_CONFIG : REPO_CONFIG,
        ),
      );
    const proofFrom = isSet(y.proof) ? REPO_WORKFLOW : DEFAULT;
    if (w.proof)
      other.push(
        row("proof.command", w.proof.command, proofFrom),
        row("proof.testFiles", w.proof.testFiles, proofFrom),
        row(
          "proof.exemptCommitTypes",
          w.proof.exemptCommitTypes.length ? w.proof.exemptCommitTypes : "none",
          isSet(y.proof?.exemptCommitTypes) ? REPO_WORKFLOW : DEFAULT,
        ),
      );
    else other.push(row("proof", "off", proofFrom));
    // A written lifecycle has it on its review stage.
    const reviewStage = written ? written.find((s: any) => s.kind === "review") : y.stages?.review;
    const names = Object.keys(w.workflows);
    other.push(
      row(
        "budget.tokensPerTask",
        settings.budget.tokensPerTask,
        fromFiles((c) => obj(c.budget).tokensPerTask, settings.budget.tokensPerTask),
      ),
      row(
        "budget.totalTokens",
        settings.budget.totalTokens,
        fromFiles((c) => obj(c.budget).totalTokens, settings.budget.totalTokens),
      ),
      row("review.maxReviews", w.maxReviews, reviewStage?.maxReviews === w.maxReviews ? REPO_WORKFLOW : DEFAULT),
      row("done.checks", w.done.checks, isSet(y.done?.checks) ? REPO_WORKFLOW : DEFAULT),
      row("workflows", names, names.length ? REPO_WORKFLOW : DEFAULT),
    );

    const drawing: Drawn[] = w.lifecycles
      ? Object.entries(w.lifecycles).map(([name, l]) => ({
          name,
          isDefault: name === w.defaultLifecycle,
          stages: l.stages.map(drawStage(w.done.checks)),
        }))
      : [{ isDefault: true, stages: w.lifecycle.map(drawStage(w.done.checks)) }];
    return {
      ok: true,
      drawing,
      reading: readingOf(w.lifecycle, w.merge, w.done.checks, w.lifecycles ? w.defaultLifecycle : undefined, w.proof),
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
    return { ok: false, error: `Orbit can't read its config: ${why}\nRun \`orbit doctor\` to see what's wrong.` };
  }
}

/** The widest a value can be and still push the sources of its group out. A longer one pushes out only its own. */
const VALUE_WIDTH = 60;
const KIND_COLOUR: Record<string, number> = { spec: 4, report: 12, build: 6, review: 13, merge: 2 };

/** One lifecycle as boxes joined by arrows, or stacked with down arrows when the row is wider than `width`. */
function drawBoxes(d: Drawn, width: number, c: (code: string, s: string) => string): string[] {
  const lines = d.stages.map((x) => {
    const l = [
      x.name,
      ...x.who,
      ...(x.kind === "merge" ? [] : x.checks ? [plural(x.checks)] : []),
      ...(x.maxReviews !== undefined ? [`up to ${x.maxReviews} ${x.maxReviews === 1 ? "review" : "reviews"}`] : []),
      x.moves,
    ];
    return l;
  });
  const w = lines.map((l) => Math.max(...l.map((t) => [...t].length)));
  const rows = Math.max(...lines.map((l) => l.length));
  const dim = (t: string) => c("2", t);
  const colourOf = (x: DrawnStage) => `38;5;${KIND_COLOUR[x.kind] ?? 8}`;
  const cell = (i: number, r: number) => {
    const t = lines[i]![r] ?? "";
    const body = t.padEnd(w[i]!);
    return `${dim("│")} ${r === 0 ? c(`1;${colourOf(d.stages[i]!)}`, body) : r === 1 ? body : dim(body)} ${dim("│")}`;
  };
  const top = (i: number) => dim(`┌${"─".repeat(w[i]! + 2)}┐`),
    bottom = (i: number) => dim(`└${"─".repeat(w[i]! + 2)}┘`);
  const n = d.stages.length;
  const across = 2 + w.reduce((a, b) => a + b + 4, 0) + 3 * (n - 1);
  // The nearest build before each review: where a failed review sends the task.
  const loops = d.stages.flatMap((x, i) => {
    if (x.kind !== "review") return [];
    for (let j = i - 1; j >= 0; j--) if (d.stages[j]!.kind === "build") return [{ from: i, to: j }];
    return [];
  });
  const out: string[] = [];
  if (across <= width) {
    const left: number[] = [];
    let at = 2;
    w.forEach((x, i) => {
      left.push(at);
      at += x + 7;
    });
    const join = (f: (i: number) => string, mid = "   ") => "  " + d.stages.map((_, i) => f(i)).join(mid);
    out.push(join(top).trimEnd());
    for (let r = 0; r < rows; r++) out.push(join((i) => cell(i, r), r === 0 ? dim(" → ") : "   ").trimEnd());
    out.push(join(bottom).trimEnd());
    for (const { from, to } of loops) {
      const a = left[to]! + 2 + Math.floor((w[to]! + 2) / 2),
        b = left[from]! + 2 + Math.floor((w[from]! + 2) / 2);
      const label = b - a - 1 >= 14 ? " failed reviews " : "";
      const run = "─".repeat(b - a - 1 - label.length);
      const half = Math.floor(run.length / 2);
      out.push(" ".repeat(a) + dim(`↑${run.slice(0, half)}`) + dim(label) + dim(`${run.slice(half)}┘`));
    }
  } else {
    d.stages.forEach((x, i) => {
      if (i) out.push("  " + dim("  ↓"));
      out.push("  " + top(i));
      for (let r = 0; r < rows; r++) if (r < lines[i]!.length) out.push("  " + cell(i, r));
      out.push("  " + bottom(i));
      const loop = loops.find((l) => l.from === i);
      if (loop) out.push("  " + dim(`  ↑ failed reviews go back to ${d.stages[loop.to]!.name}`));
    });
  }
  return out;
}

/** The drawing and the plain reading. With `verbose`, the grouped rows too, each value followed by where it came from. */
export function formatConfig(
  groups: Group[],
  opts: { colour: boolean; repo: string; drawing?: Drawn[]; reading?: string[]; width?: number; verbose?: boolean },
): string {
  const c = (code: string, s: string) => (opts.colour ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines = [`${c("1", "Orbit config")} ${c("2", opts.repo)}`];
  for (const d of opts.drawing ?? []) {
    const many = (opts.drawing?.length ?? 0) > 1;
    lines.push(
      "",
      `${c("1", d.name ? `Lifecycle ${d.name}` : "Lifecycle")}${(many || d.name) && d.isDefault ? c("2", " (default)") : ""}`,
    );
    lines.push(...drawBoxes(d, opts.width ?? 80, c));
  }
  if (opts.reading?.length) lines.push("", c("1", "In plain words"), ...opts.reading.map((t) => `  ${t}`));
  for (const g of opts.verbose ? groups : []) {
    lines.push("", c("1", g.title));
    const pad = Math.max(...g.rows.map((r) => r.label.length + (r.indent ? 2 : 0))) + 2;
    const width = Math.min(VALUE_WIDTH, Math.max(...g.rows.map((r) => (r.value ?? "").length)));
    for (const r of g.rows) {
      if (r.value === undefined) {
        lines.push(`  ${r.label}`);
        continue;
      }
      const label = `${r.indent ? "    " : "  "}${r.label}`.padEnd(pad + 2);
      lines.push(`${label}${r.value.padEnd(width)}  ${c("2", r.source ?? "")}`.trimEnd());
    }
  }
  return lines.join("\n");
}

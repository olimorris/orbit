import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filtersSkills, skillFolders, skillProblem, type AgentKind, type AgentSession } from "../acp/session.ts";
import { serversFor, skillsLine, taskSkills, type RoleServer } from "../config/load.ts";
import { type AgentRef } from "../config/workflow.ts";
import { haltRefusal } from "../halt/state.ts";
import { log, logError } from "../log.ts";
import type { SessionMeta } from "../supervisor/wire.ts";
import { guardRefusal, type StartAgent } from "../tasks/engine.ts";
import type { LiveEvent, LiveSession, StageSessionOptions } from "../tasks/live.ts";
import type { Reload } from "../tasks/reload.ts";
import { isStillSaved, runNamed, type SavedPromptRun } from "../tasks/saved-prompts.ts";
import type { Stages, StageToolDef } from "../tasks/stages.ts";
import type { TaskStore } from "../tasks/store.ts";

/**
 * Helpers (ADR 0045): agent sessions the orchestrator starts for reading that changes no code, such as an audit. A
 * helper isn't a task. Orbit runs it in the background, saves its findings to a file and wakes the orchestrator.
 *
 * Each one has a record beside its findings in .orbit/state/helpers/. The record is written as things happen, so a
 * reload carries the helper on, and a quit or a crash is noticed at the next start.
 */

/** Most characters of a summary. It goes in the orchestrator's prompt, so it stays short. */
export const SUMMARY_MAX = 1500;
const REASON_MAX = 1000;

const SUBMIT = "submit_findings";
const BLOCKED = "report_blocked";

/** What a helper can call, besides the knowledge tools. */
export const HELPER_TOOLS: Record<typeof SUBMIT | typeof BLOCKED, StageToolDef> = {
  [SUBMIT]: {
    description:
      "Hand in what you found. Call it once, when you've finished. Orbit saves the findings to a file and gives the orchestrator the summary.",
    properties: {
      summary: { type: "string", description: `What matters most, in plain words. At most ${SUMMARY_MAX} characters.` },
      findings: { type: "string", description: "Everything you found, in markdown, with file:line where it helps." },
    },
    required: ["summary", "findings"],
  },
  [BLOCKED]: {
    description: "Say you can't do what the brief asks. You stop here, and the orchestrator hears your reason.",
    properties: {
      reason: { type: "string", description: "What's stopping you and what would unblock it, in plain words" },
    },
    required: ["reason"],
  },
};

type HandIn = { summary: string } | { blocked: string };
type Outcome = { how: "finished"; summary: string } | { how: "failed" | "blocked" | "stopped"; reason: string };

type HelperRecord = {
  id: string;
  title: string;
  agent: AgentKind;
  /** When it started, in ms. */
  at: number;
  /** The saved prompt's run it reads for. */
  savedPromptRun?: SavedPromptRun;
  /** 0 for the brief, 1 for the reminder to hand in. */
  attempt: number;
  /** The prompt it's owed: set until it's sent. */
  prompt?: string;
  /** What it handed in during its turn. Its findings are already in their file. */
  got?: HandIn;
  /** Its turn ended while Orbit was handing over, so the next Orbit won't hear of it. */
  turnEnded?: { error?: string };
  /** Unset while it runs. */
  outcome?: Outcome;
  /** The orchestrator has been given the outcome, or stopped the helper itself. */
  told?: boolean;
};

type Helper = {
  record: HelperRecord;
  token: string;
  /** Unset while it starts. */
  session?: AgentSession;
  /** Its turn is running, so a hand-in counts. */
  waiting: boolean;
  /** This turn reported its tokens. */
  metered: boolean;
  /** It has ended, whatever its session still says. */
  over: boolean;
  /** Its next prompt waits for a restart that may be cancelled. */
  parked: boolean;
};

/** A helper that's running, for the TUI. */
export type RunningHelper = { id: string; title: string; at: number };
/** What the orchestrator is told. wake: it's told now, not in its next updates. savedPromptRun: the ID of the run this result carries on. */
export type HelperNews = { text: string; helper: string; wake: boolean; savedPromptRun?: string };

export type HelperDeps = {
  repo: string;
  store: Pick<TaskStore, "addOrchestratorTokens">;
  reload: Reload;
  /** Orbit's MCP address, and how a link opens and closes. */
  links: Pick<Stages, "base" | "onOpen" | "onRevoke">;
  start: StartAgent;
  /** Which agent runs helpers. */
  agent: AgentRef;
  /** Every MCP server by role. */
  servers?: RoleServer[];
  /** prompts/helper.md. */
  prompt: string;
  /** Tokens spent this run, and its budget. */
  usage(): Promise<{ tokens: number; budget?: number }>;
  /** A turn reported no tokens. */
  unmetered(agent: AgentKind): Promise<unknown>;
  news(news: HelperNews): void;
  changed(running: RunningHelper[]): void;
};

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pathFor = (token: string) => `/stage/${token}`;

export const helpersDir = ".orbit/state/helpers";

export class Helpers {
  private live = new Map<string, Helper>();

  constructor(private deps: HelperDeps) {}

  /** The helpers still running, oldest first. */
  get running(): RunningHelper[] {
    return [...this.live.values()].map(({ record: { id, title, at } }) => ({ id, title, at }));
  }

  /** The titles of the helpers still reading for a saved prompt's run. */
  readingForRun(runId: string): string[] {
    return [...this.live.values()].filter((h) => h.record.savedPromptRun?.id === runId).map((h) => h.record.title);
  }

  /**
   * The orchestrator's start_helper tool. It returns once the helper is on record, before its session has started.
   * Throws with why when none may start.
   */
  async start(input: { title: string; brief: string; skills?: string[]; savedPrompt?: string }): Promise<string> {
    const title = oneLine(input.title),
      brief = input.brief.trim();
    if (!title || !brief) throw new Error("title and brief can't be empty. No helper started.");
    const { agent } = this.deps.agent;
    this.mayStart();
    const guard = guardRefusal(agent, "helper");
    if (guard)
      throw new Error(
        `${guard} No helper started. The user can pick another agent under helper in .orbit/config.json.`,
      );
    const savedPromptRun = input.savedPrompt === undefined ? undefined : runNamed(this.deps.repo, input.savedPrompt);
    const skills = this.loadableSkills(input.skills ?? [], "No helper started.");
    const { tokens, budget } = await this.deps.usage();
    if (budget !== undefined && tokens >= budget)
      throw new Error(
        `The run's token budget is spent (${tokens} of ${budget}), so no helper started. The user can raise budget.totalTokens in .orbit/config.json, or run orbit budget reset.`,
      );
    // The budget took a moment to read.
    this.mayStart();
    const at = Date.now();
    const helper: Helper = {
      record: {
        id: this.newId(title, at),
        title,
        agent,
        at,
        ...(savedPromptRun ? { savedPromptRun } : {}),
        attempt: 0,
        prompt: `# ${title}\n\n${brief}`,
      },
      token: Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join(""),
      waiting: false,
      metered: false,
      over: false,
      parked: false,
    };
    this.save(helper.record);
    this.add(helper);
    log("engine", "helper_started", { id: helper.record.id, title, agent, skills });
    void this.launch(helper, skills);
    return `Started the helper "${title}". Its ID is ${helper.record.id}. It works in the background, and Orbit wakes you with what it found. Tell the user in a line, then end your turn.`;
  }

  /**
   * The orchestrator's stop_helper tool: ends one helper and leaves the rest. The orchestrator asked for it, so it gets
   * no news. Throws with the running helpers when none has this ID.
   */
  stop(id: string): string {
    const helper = [...this.live.values()].find((h) => h.record.id === id.trim());
    if (!helper) {
      const running = this.running.map((h) => `${h.id} ("${h.title}")`).join(", ");
      throw new Error(
        `No running helper has the ID "${id}", so nothing was stopped. ${running ? `Running: ${running}.` : "No helper is running."}`,
      );
    }
    helper.record.told = true;
    this.finish(helper, { how: "stopped", reason: "the orchestrator stopped it" });
    return `Stopped the helper "${helper.record.title}".`;
  }

  private mayStart() {
    const halted = haltRefusal(this.deps.repo);
    if (halted)
      throw new Error(
        `Orbit has been halted ${halted}, so no helper started. The user runs orbit halt --lift to carry on.`,
      );
    if (this.deps.reload.draining || this.deps.reload.closing)
      throw new Error("Orbit is reloading or restarting, so no helper started. Start it again once Orbit is back.");
  }

  /** The skills' names, checked by create_task's rules (ADR 0043). Throws on one a helper can't load. refused: what didn't happen then, as a sentence. */
  loadableSkills(raw: string[], refused: string): string[] {
    const { agent } = this.deps.agent;
    const names = taskSkills(raw.map((name) => ({ name }))).map((s) => s.name);
    const folders = skillFolders(this.deps.repo);
    for (const name of names) {
      const why = skillProblem(name, [agent], folders);
      if (why)
        throw new Error(
          `The skill "${name}" can't be given to a helper: ${why}. ${refused} Check the name, ask the user to put the skill in ${folders.join(" or ")}, or leave it out.`,
        );
    }
    return names;
  }

  private newId(title: string, at: number): string {
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 40)
        .replace(/^-|-$/g, "") || "helper";
    const base = `${new Date(at).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}-${slug}`;
    let id = base;
    for (let n = 2; existsSync(this.file(id, "json")); n++) id = `${base}-${n}`;
    return id;
  }

  private file(id: string, type: "json" | "md") {
    return join(this.deps.repo, helpersDir, `${id}.${type}`);
  }

  /** Written whole and at once, so a quit straight after loses nothing. */
  private write(file: string, text: string) {
    mkdirSync(join(this.deps.repo, helpersDir), { recursive: true });
    writeFileSync(file + ".tmp", text);
    renameSync(file + ".tmp", file);
  }
  private save(record: HelperRecord) {
    this.write(this.file(record.id, "json"), JSON.stringify(record, null, 2) + "\n");
  }

  private records(): HelperRecord[] {
    let names: string[] = [];
    try {
      names = readdirSync(join(this.deps.repo, helpersDir))
        .filter((n) => n.endsWith(".json"))
        .sort();
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_helpers", e);
    }
    return names.flatMap((name) => {
      try {
        return [JSON.parse(readFileSync(join(this.deps.repo, helpersDir, name), "utf8")) as HelperRecord];
      } catch (e) {
        logError("engine", "read_helper", e);
        return [];
      }
    });
  }

  private add(helper: Helper) {
    this.live.set(helper.token, helper);
    this.deps.links.onOpen?.(pathFor(helper.token));
    this.deps.changed(this.running);
  }

  private async launch(helper: Helper, skills: string[]) {
    // A reload waits for a session that's starting, so the next Orbit finds it whole.
    const end = this.deps.reload.begin("flow");
    const { record, token } = helper;
    try {
      const { base } = this.deps.links;
      if (!base) throw new Error("Orbit's MCP server isn't running");
      const { agent, model, effort } = this.deps.agent;
      const meta: SessionMeta = { role: "helper", label: record.title, helper: { id: record.id, token } };
      const options: StageSessionOptions = {
        cwd: this.deps.repo,
        agent,
        model,
        effort,
        role: "helper",
        instructions: [this.deps.prompt, skills.length ? skillsLine(skills) : ""].filter(Boolean).join("\n\n"),
        // The orchestrator's guard. The default one lets Bash write in the working folder, which is the user's checkout.
        access: "read-only",
        owned: [],
        guardRole: "orchestrator",
        headless: true,
        // An agent that can't limit skills won't start with a list, so it's only told the names.
        skills: filtersSkills(agent) ? skills : [],
        mcp: [{ name: "orbit", url: base + pathFor(token) }, ...serversFor(this.deps.servers, "helper")],
        onEvent: (e) => this.onEvent(helper, e),
        meta,
      };
      const session = await this.deps.start(options);
      // Stopped or halted while it started.
      if (helper.over) return session.close();
      helper.session = session;
      void this.run(helper);
    } catch (e) {
      logError("acp", "start_helper", e);
      this.finish(helper, { how: "failed", reason: `its session couldn't start: ${messageOf(e)}` });
    } finally {
      end();
    }
  }

  private onEvent(helper: Helper, e: LiveEvent) {
    if (e.kind !== "tokens") return;
    helper.metered = true;
    // A replay of one already counted.
    if (e.seen) return;
    // The orchestrator's total has its helpers' in it, so the run budget and orbit summary both count them.
    try {
      this.deps.store.addOrchestratorTokens({
        input: e.input,
        output: e.output,
        cacheRead: e.cacheRead,
        cacheWrite: e.cacheWrite ?? 0,
      });
    } catch (err) {
      logError("engine", "helper_tokens", err);
    }
  }

  /**
   * Prompts the helper until it hands in, with one reminder. rejoined: a turn sent before a reload. A handover stops
   * this where it is, and the next Orbit carries on from the record.
   */
  private async run(helper: Helper, rejoined?: Promise<void>) {
    const { record } = helper;
    const { reload } = this.deps;
    try {
      for (;;) {
        let turn = rejoined;
        if (!turn) {
          // The prompt stays on record for the next Orbit, or for a restart that's cancelled.
          if (reload.draining) {
            helper.parked = true;
            return;
          }
          const text = record.prompt!;
          delete record.prompt;
          helper.waiting = true;
          helper.metered = false;
          this.save(record);
          turn = helper.session!.prompt(text);
        }
        const error = await this.turn(helper, turn);
        if (helper.over) return;
        helper.waiting = false;
        if (!rejoined && !helper.metered)
          void this.deps.unmetered(record.agent).catch((e) => logError("engine", "helper_unmetered", e));
        rejoined = undefined;
        delete record.turnEnded;
        // A hand-in counts even when the turn then failed.
        if (record.got) return this.finish(helper, outcomeOf(record.got));
        if (error !== undefined)
          return this.finish(helper, { how: "failed", reason: `its turn ended in an error: ${error}` });
        if (record.attempt > 0)
          return this.finish(helper, {
            how: "failed",
            reason: `it ended its turn without calling ${SUBMIT}, even after a reminder`,
          });
        record.attempt = 1;
        record.prompt = `You ended without calling ${SUBMIT}. Call it now.`;
        this.save(record);
        log("engine", "helper_reminder", { id: record.id, title: record.title });
      }
    } catch (e) {
      // Orbit is reloading or quitting: the record says where the helper got to.
      if (helper.over || reload.paused(e) || reload.closing) return;
      this.finish(helper, { how: "failed", reason: messageOf(e) });
    }
  }

  /** Waits for a turn, and returns the error it ended in. Throws when Orbit is handing over or closing. */
  private async turn(helper: Helper, turn: Promise<void>): Promise<string | undefined> {
    let error: string | undefined;
    const ended = turn
      .catch((e) => {
        error = messageOf(e) || "unknown error";
      })
      .then(() => {
        // The next Orbit won't hear of a turn that ends during a handover.
        if (!this.deps.reload.handingOver || helper.over) return;
        helper.record.turnEnded = error === undefined ? {} : { error };
        this.save(helper.record);
      });
    await this.deps.reload.turn(() => ended);
    return error;
  }

  private finish(helper: Helper, outcome: Outcome) {
    if (helper.over) return;
    helper.over = true;
    this.live.delete(helper.token);
    this.deps.links.onRevoke?.(pathFor(helper.token));
    helper.session?.close();
    // The news comes first, so Orbit is never idle with a result still to tell.
    this.settle(helper.record, outcome);
    this.deps.changed(this.running);
  }

  private settle(record: HelperRecord, outcome: Outcome) {
    record.outcome = outcome;
    try {
      this.save(record);
    } catch (e) {
      logError("engine", "save_helper", e);
    }
    log("engine", "helper_ended", {
      id: record.id,
      title: record.title,
      how: outcome.how,
      ...("reason" in outcome ? { reason: outcome.reason } : {}),
    });
    if (!record.told) this.tell(record);
  }

  private tell({ id, title, outcome, savedPromptRun }: HelperRecord) {
    if (!outcome) return;
    const text =
      outcome.how === "finished"
        ? `The helper "${title}" finished. The user hasn't seen this, so bring them what it found. Its summary:\n${outcome.summary.replace(/^/gm, "  ")}\n  Full findings: ${helpersDir}/${id}.md. Read the file only when you need more than the summary.`
        : outcome.how === "stopped"
          ? `The helper "${title}" stopped before it finished: ${outcome.reason}.`
          : `The helper "${title}" didn't finish: ${outcome.reason.replace(/\.$/, "")}. The user hasn't been told, so tell them and say what you suggest.`;
    const wake = outcome.how !== "stopped";
    if (!savedPromptRun) return this.deps.news({ text, helper: id, wake });
    const aboutRun = this.savedPromptNews(savedPromptRun);
    // A stopped helper leaves nothing to carry on with, so its news doesn't hold up another run.
    this.deps.news({
      text: `${text}\n  ${aboutRun}`,
      helper: id,
      wake,
      ...(wake ? { savedPromptRun: savedPromptRun.id } : {}),
    });
  }

  /** What a helper's news says about the saved prompt it read for. */
  private savedPromptNews(run: SavedPromptRun): string {
    const { name } = run;
    if (!isStillSaved(this.deps.repo, run))
      return `It read for the saved prompt "${name}", which has been deleted since. Ask the user before you create any task for it.`;
    return `It read for a run of the saved prompt "${name}". If something needs changing, create the tasks straight away with \`create_task\` and \`savedPrompt: "${name}"\`, without asking: the user's yes to the saved prompt covers them. When there's nothing to do, say so in one line.`;
  }

  /** The orchestrator has been given this helper's outcome, so no later start tells it again. */
  told(id: string) {
    try {
      const record = JSON.parse(readFileSync(this.file(id, "json"), "utf8")) as HelperRecord;
      this.save({ ...record, told: true });
    } catch (e) {
      logError("engine", "helper_told", e);
    }
  }

  /**
   * Picks up where the last Orbit left off: carries on the helpers whose sessions outlived a reload, fails the ones that
   * went with a quit or a crash, and tells the orchestrator of any outcome it never got. queued: the ones already in its
   * saved updates. Set links.base first.
   */
  resume(sessions: LiveSession[], queued: Set<string>) {
    const halted = haltRefusal(this.deps.repo) !== undefined;
    const left = new Map(sessions.flatMap((s) => (s.meta.helper ? [[s.meta.helper.id, s] as const] : [])));
    for (const record of this.records()) {
      if (record.outcome) {
        if (!record.told && !queued.has(record.id)) this.tell(record);
        continue;
      }
      const found = left.get(record.id);
      if (found && !halted) {
        left.delete(record.id);
        this.rejoin(record, found);
      } else if (record.got) this.settle(record, outcomeOf(record.got));
      else this.settle(record, halted ? HALTED : { how: "failed", reason: "Orbit closed while it was running" });
    }
    const kept = new Set([...this.live.values()].map((h) => h.record.id));
    for (const s of sessions) if (!s.meta.helper || !kept.has(s.meta.helper.id)) s.attach(() => {}).session.close();
  }

  private rejoin(record: HelperRecord, { meta, attach }: LiveSession) {
    // An unsent prompt means no turn is running.
    const helper: Helper = {
      record,
      token: meta.helper!.token,
      waiting: record.prompt === undefined,
      metered: false,
      over: false,
      parked: false,
    };
    this.add(helper);
    const { session, turn } = attach((e) => this.onEvent(helper, e));
    helper.session = session;
    log("engine", "helper_rejoined", { id: record.id, title: record.title });
    turn?.catch(() => {});
    if (record.prompt !== undefined) return void this.run(helper);
    const ended = record.turnEnded;
    void this.run(
      helper,
      ended
        ? ended.error === undefined
          ? Promise.resolve()
          : Promise.reject(new Error(ended.error))
        : (turn ?? Promise.resolve()),
    );
  }

  /** orbit halt was run: every helper stops, and the orchestrator hears of it in its next updates. */
  halt() {
    for (const h of [...this.live.values()]) this.finish(h, HALTED);
  }

  /** A restart was cancelled: the helpers whose next prompt waited for it carry on. */
  carryOn() {
    for (const h of this.live.values())
      if (h.parked) {
        h.parked = false;
        void this.run(h);
      }
  }

  /** Orbit is quitting. The records stay as they are, and the next start says what happened. */
  closeAll() {
    for (const h of this.live.values()) {
      h.over = true;
      h.session?.close();
    }
  }

  /** What the helper on this link may call. Undefined when the link isn't a helper's. */
  find(token: string): { call(tool: string, args: Record<string, unknown>): string } | undefined {
    const helper = this.live.get(token);
    return helper && { call: (tool, args) => this.submit(helper, tool as keyof typeof HELPER_TOOLS, args) };
  }

  /** The helper hands in. Throws with what to fix, for the helper to read. */
  private submit(helper: Helper, tool: keyof typeof HELPER_TOOLS, args: Record<string, unknown>): string {
    const { record } = helper;
    const refuse = (error: string): never => {
      log("mcp", "helper_rejected", { tool, id: record.id, error });
      throw new Error(error);
    };
    if (helper.over || !helper.waiting) refuse("Orbit isn't waiting for anything from this session right now.");
    const text = (name: string) =>
      String(args[name] ?? "").trim() ||
      refuse(`${tool} was refused: ${name} can't be empty. Fix it and call \`${tool}\` again.`);
    if (tool === BLOCKED) {
      record.got = { blocked: cut(oneLine(text("reason")), REASON_MAX) };
      this.save(record);
      log("mcp", "helper_blocked", { id: record.id, title: record.title, reason: record.got.blocked });
      return "Noted. The orchestrator hears your reason. End your turn.";
    }
    const summary = text("summary"),
      findings = text("findings");
    if (summary.length > SUMMARY_MAX)
      refuse(
        `${SUBMIT} was refused: summary is ${summary.length} characters and the most is ${SUMMARY_MAX}. Shorten it, leave the detail in findings, and call \`${SUBMIT}\` again.`,
      );
    this.write(this.file(record.id, "md"), `${findings.startsWith("# ") ? "" : `# ${record.title}\n\n`}${findings}\n`);
    record.got = { summary };
    this.save(record);
    log("mcp", "helper_submit", {
      id: record.id,
      title: record.title,
      sizes: { summary: summary.length, findings: findings.length },
    });
    return "Received. End your turn without further tool calls.";
  }
}

const HALTED: Outcome = { how: "stopped", reason: "the user ran orbit halt" };
const outcomeOf = (got: HandIn): Outcome =>
  "summary" in got ? { how: "finished", summary: got.summary } : { how: "blocked", reason: got.blocked };

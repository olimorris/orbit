import { z } from "zod";
import { log } from "../log.ts";
import { checkSpec } from "./spec.ts";
import type { Stage } from "../tui/theme.ts";
import type { NewThreadEvent } from "./thread.ts";
import type { SessionMeta } from "../supervisor/wire.ts";

/**
 * How a stage agent hands its work to Ratchet: by calling a tool, never by what it says. Each stage agent session
 * gets a Grant: its own MCP URL with a token Ratchet maps back to a task and a role. The session sees only its own
 * submit tool, report_blocked, report_progress and the knowledge tools. A worker also gets run_checks. A submission is checked against a schema before Ratchet takes it.
 */

export type StageRole = "spec" | "research" | "design" | "implement" | "review";

/** The tool that finishes each role's step. */
export const ROLE_TOOL = { spec: "submit_spec", research: "submit_research", design: "submit_design", implement: "submit_build", review: "submit_verdict" } as const satisfies Record<StageRole, string>;
export type SubmitTool = (typeof ROLE_TOOL)[StageRole];
export const BLOCKED_TOOL = "report_blocked";
export const PROGRESS_TOOL = "report_progress";
export const RUN_CHECKS_TOOL = "run_checks";
type StageTool = SubmitTool | typeof BLOCKED_TOOL | typeof PROGRESS_TOOL | typeof RUN_CHECKS_TOOL;

/** The stage a role works in. A thread event's stage comes from here, never from the agent. */
const ROLE_STAGE: Record<StageRole, Stage> = { spec: "spec", research: "build", design: "build", implement: "build", review: "review" };

/** A thread event a stage session causes: what it handed in, or a line of progress. */
export type StageEvent = Extract<NewThreadEvent, { kind: "result" | "progress" }>;

/** What a session handed over: the validated arguments of its submit tool, or why it can't go on. */
export type Handoff = { kind: "submitted"; tool: SubmitTool; value: Record<string, any> } | { kind: "blocked"; reason: string };

type Prop = { type: "string" | "array"; description: string; enum?: string[] };
export type StageToolDef = { description: string; properties: Record<string, Prop>; required: string[] };

export const STAGE_TOOLS: Record<StageTool, StageToolDef> = {
  submit_spec: {
    description: "Hand in the task's spec. Call it once the spec is written, and again with the whole revised spec when the user replies. Ratchet checks it has every heading from the spec template and at least one backticked owned path, and tells you what's missing.",
    properties: { markdown: { type: "string", description: "The whole spec in markdown, following the spec template's headings. No code fence around it." } },
    required: ["markdown"],
  },
  submit_research: {
    description: "Hand in your research notes. Call it once, when you've finished reading.",
    properties: { notes: { type: "string", description: "The notes: the files that matter with paths and line ranges, how they work today, and anything that could trip the build." } },
    required: ["notes"],
  },
  submit_design: {
    description: "Hand in your design. Call it once, when it's done.",
    properties: { design: { type: "string", description: "What changes in which files, in what order, and the tests to add." } },
    required: ["design"],
  },
  submit_build: {
    description: "Say you've finished building. Call it when the work is in the worktree. Ratchet runs its checks and commits for you.",
    properties: { summary: { type: "string", description: "What you changed, and anything you couldn't do." } },
    required: ["summary"],
  },
  submit_verdict: {
    description: "Hand in your review. Call it once, when you've judged the change.",
    properties: {
      verdict: { type: "string", enum: ["approve", "changes"], description: "approve when the change meets the spec, changes when it needs work" },
      risk: { type: "string", enum: ["low", "medium", "high"], description: "How risky merging it is" },
      summary: { type: "string", description: "One sentence" },
      findings: { type: "array", description: "Each finding, one sentence, with file:line. Needed when the verdict is changes." },
    },
    required: ["verdict", "risk", "summary", "findings"],
  },
  report_blocked: {
    description: "Say you can't go on, such as when you need a file you don't own or the spec contradicts itself. The task stops and the user sees your reason. Don't use it to ask a question you can answer yourself.",
    properties: { reason: { type: "string", description: "What's stopping you and what would unblock it, in plain words" } },
    required: ["reason"],
  },
  run_checks: {
    description: "Run the task's checks, the same ones Ratchet runs when you hand in, and get their output. Use it instead of running the checks or the whole test suite yourself. Ratchet runs only so many checks at once across every task, so it can wait for a turn. If it says the checks are still running, call it again. When they pass and you change nothing more, Ratchet doesn't run them again at hand-in.",
    properties: {},
    required: [],
  },
  report_progress: {
    description: "Post a one-line update to the task's thread while you work, such as what you're doing now. It isn't a hand-in and doesn't end your turn, so carry on after it.",
    properties: { text: { type: "string", description: "One short line, like: Running the tests" } },
    required: ["text"],
  },
};

const text = (name: string) => z.string({ error: `${name} must be a string` }).trim().min(1, `${name} can't be empty`);
const schemas = {
  submit_spec: z.strictObject({ markdown: text("markdown") }),
  submit_research: z.strictObject({ notes: text("notes") }),
  submit_design: z.strictObject({ design: text("design") }),
  submit_build: z.strictObject({ summary: text("summary") }),
  submit_verdict: z.strictObject({
    verdict: z.enum(["approve", "changes"], { error: 'verdict must be "approve" or "changes"' }),
    risk: z.enum(["low", "medium", "high"], { error: 'risk must be "low", "medium" or "high"' }),
    summary: text("summary"),
    findings: z.array(text("a finding"), { error: "findings must be an array of strings" }),
  }).refine((v) => v.verdict === "approve" || v.findings.length > 0, { path: ["findings"], message: 'a verdict of "changes" needs at least one finding saying what to change' }),
  report_blocked: z.strictObject({ reason: text("reason") }),
  run_checks: z.strictObject({}),
  report_progress: z.strictObject({ text: text("text").transform((t) => t.replace(/\s+/g, " ")) }),
};

/** What a session's checks can depend on. The spec's is its template. */
export type GrantContext = { template?: string };

/** Checks a tool call's arguments. The error says what to fix, for the agent to read. */
export function validate(tool: StageTool, args: unknown, context: GrantContext = {}): { ok: true; value: Record<string, any> } | { ok: false; error: string } {
  const parsed = schemas[tool].safeParse(args);
  if (!parsed.success) return { ok: false, error: `${tool} was refused:\n` + parsed.error.issues.map((i) => `- ${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("\n") + "\nFix it and call \`" + tool + "\` again." };
  const value = parsed.data as Record<string, any>;
  if (tool === "submit_spec") {
    const problems = checkSpec(value.markdown, context.template ?? "");
    if (problems.length) return { ok: false, error: "submit_spec was refused. The spec isn't complete:\n" + problems.map((p) => "- " + p).join("\n") + "\nFix it and call `submit_spec` again with the whole spec." };
  }
  return { ok: true, value };
}

/** How big each argument is, for the log. The text itself is saved in the task's files. */
const sizes = (args: unknown) =>
  typeof args === "object" && args !== null ? Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "string" ? v.length : Array.isArray(v) ? `${v.length} items` : typeof v])) : {};

/** One stage agent session's way to hand in its work. */
export class Grant {
  /** The tool that finishes this session's step. */
  readonly tool: SubmitTool;
  private got?: Handoff;

  constructor(readonly token: string, readonly task: string, readonly role: StageRole, /** Names the session in the log, such as the reviewer. */ readonly session: string, readonly context: GrantContext, private stages: Stages, private waiting = false) {
    this.tool = ROLE_TOOL[role];
  }

  /** The tools this session can call, besides the knowledge tools. */
  get tools(): string[] { return [this.tool, BLOCKED_TOOL, PROGRESS_TOOL, ...(this.role === "implement" ? [RUN_CHECKS_TOOL] : [])]; }

  /** Who a thread event is from: this session's stage and role, and a reviewer's name. */
  get from() { return { stage: ROLE_STAGE[this.role], role: this.role, ...(this.role === "review" ? { reviewer: this.session } : {}) }; }

  /** What a hand-in puts in the task's thread. The spec stage puts nothing: its drafts arrive as messages. */
  result(value: Record<string, any>): StageEvent | undefined {
    if (this.role === "spec") return undefined;
    const at = { kind: "result" as const, ...this.from };
    if (this.role !== "review") return { ...at, text: String(value.notes ?? value.design ?? value.summary) };
    const findings = (value.findings as string[]).map((f) => "- " + f.replace(/\s+/g, " ")).join("\n");
    return { ...at, verdict: value.verdict, risk: value.risk, text: [value.summary, findings].filter(Boolean).join("\n\n") };
  }

  get url(): string { return this.stages.urlFor(this.token); }

  /** This grant as plain JSON, in its session's meta. Stages.restore rebuilds it after a reload. A hand-in it already holds isn't in it. */
  meta(): SessionMeta {
    const { token, task, role, context, waiting } = this;
    return { task, role, label: this.session, grant: { token, task, role, context, waiting } };
  }

  /** Ratchet is about to prompt: the next submission counts, and an earlier one doesn't. */
  expect() { this.got = undefined; this.waiting = true; }

  /** A turn sent before a reload is still being waited for. got is what it had handed in by then. */
  rejoin(got?: Handoff) { this.got ??= got; this.waiting = true; }

  /** The turn ended. Returns what the session handed in during it, and stops taking submissions. */
  take(): Handoff | undefined {
    const got = this.got;
    this.got = undefined;
    this.waiting = false;
    return got;
  }

  /** The worker called run_checks. Returns the checks' result, or that they're still running. */
  async runChecks(args: unknown): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const at = { tool: RUN_CHECKS_TOOL, role: this.role, session: this.session };
    const refused = (error: string) => { log("mcp", "stage_denied", { ...at, error }, this.task); return { ok: false as const, error }; };
    if (!this.tools.includes(RUN_CHECKS_TOOL)) return refused(`run_checks isn't a tool for this session. Only a worker runs the checks.`);
    if (!this.waiting) return refused("Ratchet isn't waiting for anything from this session right now.");
    const checked = validate(RUN_CHECKS_TOOL, args ?? {}, this.context);
    if (!checked.ok) return checked;
    if (!this.stages.onRunChecks) return refused("Ratchet can't run checks right now. Hand in, and Ratchet runs them then.");
    log("mcp", "stage_run_checks", at, this.task);
    return { ok: true, text: await this.stages.onRunChecks(this) };
  }

  /** The agent called one of this session's tools. Returns what to tell it. */
  submit(tool: string, args: unknown): { ok: true; text: string } | { ok: false; error: string } {
    const at = { tool, role: this.role, session: this.session, sizes: sizes(args) };
    if (tool === RUN_CHECKS_TOOL) return { ok: false, error: "run_checks runs the checks. It isn't a hand-in." };
    if (!this.tools.includes(tool)) {
      const error = `${tool} isn't a tool for this session. It's the ${this.role} stage, so it finishes with ${this.tool}.`;
      log("mcp", "stage_denied", { ...at, error }, this.task);
      return { ok: false, error };
    }
    if (!this.waiting) {
      const error = "Ratchet isn't waiting for anything from this session right now.";
      log("mcp", "stage_denied", { ...at, error }, this.task);
      return { ok: false, error };
    }
    const checked = validate(tool as StageTool, args, this.context);
    if (!checked.ok) {
      log("mcp", "stage_rejected", { ...at, error: checked.error }, this.task);
      return checked;
    }
    if (tool === PROGRESS_TOOL) {
      log("mcp", "stage_progress", at, this.task);
      this.stages.onProgress?.(this.task, { kind: "progress", ...this.from, text: checked.value.text });
      return { ok: true, text: "Noted. Carry on." };
    }
    if (tool === BLOCKED_TOOL) {
      this.got = { kind: "blocked", reason: checked.value.reason };
      log("mcp", "stage_blocked", { ...at, reason: checked.value.reason }, this.task);
      this.stages.onHandoff?.(this, this.got);
      return { ok: true, text: "Noted. The task stops here and the user sees your reason. End your turn." };
    }
    this.got = { kind: "submitted", tool: tool as SubmitTool, value: checked.value };
    log("mcp", "stage_submit", at, this.task);
    this.stages.onHandoff?.(this, this.got);
    return { ok: true, text: `Received. Ratchet takes it from here, so end your turn without further tool calls.` };
  }

  /** The session is over. Its link stops working. */
  close() { this.stages.revoke(this.token); }
}

/** Every open stage session's Grant, by token. The MCP server finds the caller's here. */
export class Stages {
  /** Where the MCP server listens, such as http://127.0.0.1:51234. Set when it starts. */
  base?: string;
  /** Takes each progress line a session posts. */
  onProgress?: (task: string, event: StageEvent) => void;
  /** Runs a worker's run_checks and says how it went. */
  onRunChecks?: (grant: Grant) => Promise<string>;
  /** Takes each hand-in as it arrives, so it can be saved before the turn ends. */
  onHandoff?: (grant: Grant, got: Handoff) => void;
  /** Takes each path that opens, such as /stage/<token>, so the supervisor can serve it. */
  onOpen?: (path: string) => void;
  /** Takes each path that's revoked. */
  onRevoke?: (path: string) => void;
  private grants = new Map<string, Grant>();

  /** Opens a session's grant. Its URL carries a token nobody can guess. */
  open(task: string, role: StageRole, session: string, context: GrantContext = {}): Grant {
    if (!this.base) throw new Error("Ratchet's MCP server isn't running, so stage agents have nowhere to hand in their work.");
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
    const grant = this.add(new Grant(token, task, role, session, context, this));
    log("mcp", "stage_open", { role, session, tool: grant.tool }, task);
    return grant;
  }

  /** Rebuilds a grant from its session's meta, with the same token, so its URL still works. Undefined when the meta has none. */
  restore({ grant: saved, label }: SessionMeta): Grant | undefined {
    if (!saved) return undefined;
    if (!this.base) throw new Error("Ratchet's MCP server isn't running, so stage agents have nowhere to hand in their work.");
    const { token, task, role, context, waiting } = saved;
    const grant = this.add(new Grant(token, task, role, label, context, this, waiting));
    log("mcp", "stage_restore", { role, session: label, waiting }, task);
    return grant;
  }

  private add(grant: Grant): Grant {
    this.grants.set(grant.token, grant);
    this.onOpen?.(this.pathFor(grant.token));
    return grant;
  }

  private pathFor(token: string): string { return `/stage/${token}`; }

  find(token: string): Grant | undefined { return this.grants.get(token); }

  urlFor(token: string): string { return this.base + this.pathFor(token); }

  revoke(token: string) { if (this.grants.delete(token)) this.onRevoke?.(this.pathFor(token)); }
}

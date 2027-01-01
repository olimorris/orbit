import { z } from "zod";
import { log } from "../../log.ts";
import { checkSpec } from "./spec.ts";
import { checkShots } from "./shots.ts";
import type { StageKind } from "../../config/lifecycle.ts";
import type { Stage } from "../../tui/theme.ts";
import type { NewThreadEvent } from "../thread.ts";
import type { SessionMeta } from "../../supervisor/wire.ts";

/**
 * How a stage agent hands its work to Orbit: by calling a tool, never by what it says. Each stage agent session
 * gets a Grant: its own MCP URL with a token Orbit maps back to a task and a role. The session sees only its own
 * submit tool, report_blocked, report_progress and the knowledge tools, and a worker also run_checks. A submission is
 * checked against a schema before Orbit takes it.
 */

export type StageRole = "spec" | "research" | "design" | "implement" | "review";

/** The stage kinds with an agent that hands in. merge has none. */
export type HandInKind = Exclude<StageKind, "merge">;
/** The tool that finishes each kind of stage (ADR 0022). */
export const KIND_TOOL = {
  spec: "submit_spec",
  report: "submit_report",
  build: "submit_build",
  review: "submit_verdict",
} as const satisfies Record<HandInKind, string>;
export type SubmitTool = (typeof KIND_TOOL)[HandInKind];
const ROLE_KIND: Record<StageRole, HandInKind> = {
  spec: "spec",
  research: "report",
  design: "report",
  implement: "build",
  review: "review",
};
export const BLOCKED_TOOL = "report_blocked";
export const PROGRESS_TOOL = "report_progress";
/** Runs the done checks for a worker. Not a hand-in. */
export const CHECKS_TOOL = "run_checks";
type StageTool = SubmitTool | typeof BLOCKED_TOOL | typeof PROGRESS_TOOL | typeof CHECKS_TOOL;

/** The stage a role works in. A thread event's stage comes from here, never from the agent. */
const ROLE_STAGE: Record<StageRole, Stage> = {
  spec: "spec",
  research: "build",
  design: "build",
  implement: "build",
  review: "review",
};

/** A thread event a stage session causes: what it handed in, or a line of progress. */
export type StageEvent = Extract<NewThreadEvent, { kind: "result" | "progress" }>;

/** What a session handed over: the validated arguments of its submit tool, or why it can't go on. */
export type Handoff =
  | { kind: "submitted"; tool: SubmitTool; value: Record<string, any> }
  | {
      kind: "blocked";
      reason: string;
      /** The paths a worker says it couldn't make, write or replace. */
      paths?: string[];
      /** A worker says the sandbox is what stopped it. */
      stoppedBySandbox?: true;
    };

/** items: an array's item schema, strings unless given. An array of objects isn't checked here: its tool says what it takes. */
type Prop = {
  type: "string" | "array" | "boolean";
  description: string;
  enum?: string[];
  items?: Record<string, unknown>;
};
export type StageToolDef = { description: string; properties: Record<string, Prop>; required: string[] };

export const STAGE_TOOLS: Record<StageTool, StageToolDef> = {
  submit_spec: {
    description:
      "Hand in the task's spec. Call it once the spec is written, and again with the whole revised spec when the user replies. Orbit checks it has every heading from the spec template and at least one backticked owned path, and tells you what's missing.",
    properties: {
      markdown: {
        type: "string",
        description: "The whole spec in markdown, following the spec template's headings. No code fence around it.",
      },
    },
    required: ["markdown"],
  },
  submit_report: {
    description: "Hand in your report. Call it once, when you've finished.",
    properties: {
      report: { type: "string", description: "The whole report in markdown, covering what your instructions ask for." },
    },
    required: ["report"],
  },
  submit_build: {
    description:
      "Say you've finished building. Call it when the work is in the worktree. Orbit runs its checks and commits for you. Send a walkthrough too, so the user can understand the change without reading the whole diff, and send it again on any later call after changing files.",
    properties: {
      summary: { type: "string", description: "What you changed, and anything you couldn't do." },
      screenshots: {
        type: "array",
        description:
          "Absolute paths of the PNG screenshots you took with `bun run shot`, for a change to what the TUI shows. Orbit copies them, and any .json file next to each, into the task's state folder.",
      },
      walkthrough: {
        type: "array",
        description:
          "About 3 to 5 steps that walk the user through the task's whole change, not only the latest round, in the order to read them.",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "What this step does, in a few words" },
            why: { type: "string", description: "What changed and why, in plain words" },
            refs: {
              type: "array",
              items: { type: "string" },
              description:
                "Only the key changed lines, such as 'src/a.ts:10-24' or 'src/a.ts:10', numbered as in the file you hand in. A deleted file is its path alone.",
            },
          },
          required: ["title", "why", "refs"],
        },
      },
      prDescription: {
        type: "string",
        description:
          "The repo's pull request template, filled in for your change: the whole text, with its headings kept in order. Send it only when your prompt names a template. Tick a checkbox only when it's true and you did that thing. Leave anything only a person can confirm unticked. Send it again on a later call if your changes made it out of date.",
      },
      foundIssues: {
        type: "array",
        description:
          "Real problems you came across outside your task and didn't fix. Orbit passes them to the orchestrator. Don't list your own unfinished work, which goes in the summary, or ideas for improvements. Most tasks have none, so an empty list is normal. Don't repeat an issue on a later call.",
        items: {
          type: "object",
          properties: {
            file: { type: "string", description: "The file the problem is in, from the repo's root" },
            problem: { type: "string", description: "What goes wrong, and when" },
          },
          required: ["file", "problem"],
        },
      },
    },
    required: ["summary"],
  },
  submit_verdict: {
    description: "Hand in your review. Call it once, when you've judged the change.",
    properties: {
      verdict: {
        type: "string",
        enum: ["approve", "changes"],
        description: "approve when the change meets the spec, changes when it needs work",
      },
      risk: { type: "string", enum: ["low", "medium", "high"], description: "How risky merging it is" },
      summary: { type: "string", description: "One sentence" },
      findings: {
        type: "array",
        description: "Each finding, one sentence, with file:line. Needed when the verdict is changes.",
      },
    },
    required: ["verdict", "risk", "summary", "findings"],
  },
  report_blocked: {
    description:
      "Say you can't go on, such as when you need a file you don't own or the spec contradicts itself. The task stops and the user sees your reason. Don't use it to ask a question you can answer yourself.",
    properties: {
      reason: { type: "string", description: "What's stopping you and what would unblock it, in plain words" },
      paths: {
        type: "array",
        description:
          "For a worker. Each path you couldn't make, write or replace, from the repo's root, such as 'docs/api/index.md'. End a folder with a slash. Orbit works out what's wrong with each and what the task should own instead. Leave stoppedBySandbox out for these",
      },
      stoppedBySandbox: {
        type: "boolean",
        description:
          "For a worker. true only when the task can't be done inside Orbit's sandbox at all, such as one that needs Docker or a real browser. Orbit can then ask the user to turn it off for this repo's workers. Leave it out for anything else, even if the sandbox refused something along the way. A path you can't write goes in paths",
      },
    },
    required: ["reason"],
  },
  report_progress: {
    description:
      "Post a one-line update to the task's thread while you work, such as what you're doing now. It isn't a hand-in and doesn't end your turn, so carry on after it.",
    properties: { text: { type: "string", description: "One short line, like: Running the tests" } },
    required: ["text"],
  },
  run_checks: {
    description:
      "Run Orbit's checks on your worktree and get each command's result. Use it instead of running the checks or the whole test suite yourself, even when the repo's own instructions say to. Running one test file while you work is fine. It holds until the checks finish, so call it once per change. If it says they're still running, call it again straight away: it waits on the same run. It isn't a hand-in, so carry on after it.",
    properties: {},
    required: [],
  },
};

const text = (name: string) =>
  z
    .string({ error: `${name} must be a string` })
    .trim()
    .min(1, `${name} can't be empty`);
const oneLine = (name: string) => text(name).transform((t) => t.replace(/\s+/g, " "));
const schemas = {
  submit_spec: z.strictObject({ markdown: text("markdown") }),
  submit_report: z.strictObject({ report: text("report") }),
  submit_build: z.strictObject({
    summary: text("summary"),
    screenshots: z
      .array(z.string({ error: "screenshots must be an array of strings" }), {
        error: "screenshots must be an array of strings",
      })
      .optional(),
    /* A bad one never refuses the hand-in: takeWalkthrough ignores it. */ walkthrough: z.unknown().optional(),
    /* Nor does this one: takePrDescription ignores it. */ prDescription: z.unknown().optional(),
    // A bad entry refuses the hand-in, so the worker sends it again and no issue is lost.
    foundIssues: z
      .array(
        z.strictObject(
          { file: oneLine("file"), problem: oneLine("problem") },
          { error: (issue) => (issue.code === "invalid_type" ? "each issue must be { file, problem }" : undefined) },
        ),
        { error: "foundIssues must be an array of { file, problem }" },
      )
      .optional(),
  }),
  submit_verdict: z
    .strictObject({
      verdict: z.enum(["approve", "changes"], { error: 'verdict must be "approve" or "changes"' }),
      risk: z.enum(["low", "medium", "high"], { error: 'risk must be "low", "medium" or "high"' }),
      summary: text("summary"),
      findings: z.array(text("a finding"), { error: "findings must be an array of strings" }),
    })
    .refine((v) => v.verdict === "approve" || v.findings.length > 0, {
      path: ["findings"],
      message: 'a verdict of "changes" needs at least one finding saying what to change',
    }),
  report_blocked: z.strictObject({
    reason: text("reason"),
    paths: z.array(text("a path"), { error: "paths must be an array of strings" }).optional(),
    stoppedBySandbox: z.boolean({ error: "stoppedBySandbox must be true or false" }).optional(),
  }),
  report_progress: z.strictObject({ text: oneLine("text") }),
  run_checks: z.strictObject({}),
};

/** What a session's checks can depend on. The spec's is its template. */
export type GrantContext = { template?: string };

/** Checks a tool call's arguments. The error says what to fix, for the agent to read. */
export function validate(
  tool: StageTool,
  args: unknown,
  context: GrantContext = {},
): { ok: true; value: Record<string, any> } | { ok: false; error: string } {
  const parsed = schemas[tool].safeParse(args);
  if (!parsed.success)
    return {
      ok: false,
      error:
        `${tool} was refused:\n` +
        parsed.error.issues.map((i) => `- ${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("\n") +
        "\nFix it and call \`" +
        tool +
        "\` again.",
    };
  const value = parsed.data as Record<string, any>;
  if (tool === "submit_spec") {
    const problems = checkSpec(value.markdown, context.template ?? "");
    if (problems.length)
      return {
        ok: false,
        error:
          "submit_spec was refused. The spec isn't complete:\n" +
          problems.map((p) => "- " + p).join("\n") +
          "\nFix it and call `submit_spec` again with the whole spec.",
      };
  }
  if (tool === "submit_build" && value.screenshots?.length) {
    const bad = checkShots(value.screenshots);
    if (bad)
      return {
        ok: false,
        error: `submit_build was refused. ${bad}.\nGive the absolute path of each PNG you took, then call \`submit_build\` again.`,
      };
  }
  return { ok: true, value };
}

/** How big each argument is, for the log. The text itself is saved in the task's files. */
const sizes = (args: unknown) =>
  typeof args === "object" && args !== null
    ? Object.fromEntries(
        Object.entries(args).map(([k, v]) => [
          k,
          typeof v === "string" ? v.length : Array.isArray(v) ? `${v.length} items` : typeof v,
        ]),
      )
    : {};

/** One stage agent session's way to hand in its work. */
export class Grant {
  /** The tool that finishes this session's step. */
  readonly tool: SubmitTool;
  private got?: Handoff;

  constructor(
    readonly token: string,
    readonly task: string,
    readonly role: StageRole,
    /** Names the session in the log, such as the reviewer. */ readonly session: string,
    readonly context: GrantContext,
    private stages: Stages,
    private waiting = false,
  ) {
    this.tool = KIND_TOOL[ROLE_KIND[role]];
  }

  /** The tools this session can call, besides the knowledge tools. */
  get tools(): string[] {
    return [this.tool, BLOCKED_TOOL, PROGRESS_TOOL, ...(this.role === "implement" ? [CHECKS_TOOL] : [])];
  }

  /** Who a thread event is from: this session's stage and role, and a reviewer's name. */
  get from() {
    return {
      stage: ROLE_STAGE[this.role],
      role: this.role,
      ...(this.role === "review" ? { reviewer: this.session } : {}),
    };
  }

  /** What a hand-in puts in the task's thread. The spec stage puts nothing: its drafts arrive as messages. */
  result(value: Record<string, any>): StageEvent | undefined {
    if (this.role === "spec") return undefined;
    const at = { kind: "result" as const, ...this.from };
    if (this.role !== "review")
      return {
        ...at,
        text: String(value.report ?? value.summary),
        ...(value.shots?.length ? { shots: value.shots } : {}),
        ...(value.foundIssues?.length ? { foundIssues: value.foundIssues } : {}),
      };
    const findings = (value.findings as string[]).map((f) => "- " + f.replace(/\s+/g, " ")).join("\n");
    return {
      ...at,
      verdict: value.verdict,
      risk: value.risk,
      text: [value.summary, findings].filter(Boolean).join("\n\n"),
    };
  }

  get url(): string {
    return this.stages.urlFor(this.token);
  }

  /** This grant as plain JSON, in its session's meta. Stages.restore rebuilds it after a reload. A hand-in it already holds isn't in it. */
  meta(): SessionMeta {
    const { token, task, role, context, waiting } = this;
    return { task, role, label: this.session, grant: { token, task, role, context, waiting } };
  }

  /** Orbit is about to prompt: the next submission counts, and an earlier one doesn't. */
  expect() {
    this.got = undefined;
    this.waiting = true;
  }

  /** A turn sent before a reload is still being waited for. got is what it had handed in by then. */
  rejoin(got?: Handoff) {
    this.got ??= got;
    this.waiting = true;
  }

  /** The turn ended. Returns what the session handed in during it, and stops taking submissions. */
  take(): Handoff | undefined {
    const got = this.got;
    this.got = undefined;
    this.waiting = false;
    return got;
  }

  /** The agent called one of this session's tools. Returns what to tell it, which for run_checks comes later. */
  submit(tool: string, args: unknown): { ok: true; text: string | Promise<string> } | { ok: false; error: string } {
    const at = { tool, role: this.role, session: this.session, sizes: sizes(args) };
    if (!this.tools.includes(tool)) {
      const error = `${tool} isn't a tool for this session. It's the ${this.role} stage, so it finishes with ${this.tool}.`;
      log("mcp", "stage_denied", { ...at, error }, this.task);
      return { ok: false, error };
    }
    if (!this.waiting) {
      const error = "Orbit isn't waiting for anything from this session right now.";
      log("mcp", "stage_denied", { ...at, error }, this.task);
      return { ok: false, error };
    }
    const checked = validate(tool as StageTool, args, this.context);
    if (!checked.ok) {
      log("mcp", "stage_rejected", { ...at, error: checked.error }, this.task);
      return checked;
    }
    if (tool === CHECKS_TOOL) {
      if (!this.stages.onChecks) return { ok: false, error: "Orbit can't run checks for this session." };
      return { ok: true, text: this.stages.onChecks(this.task) };
    }
    if (tool === PROGRESS_TOOL) {
      log("mcp", "stage_progress", at, this.task);
      this.stages.onProgress?.(this.task, { kind: "progress", ...this.from, text: checked.value.text });
      return { ok: true, text: "Noted. Carry on." };
    }
    if (tool === BLOCKED_TOOL) {
      const { reason, paths, stoppedBySandbox } = checked.value;
      const isWorker = this.role === "implement";
      this.got = {
        kind: "blocked",
        reason,
        ...(isWorker && paths?.length ? { paths } : {}),
        ...(isWorker && stoppedBySandbox ? { stoppedBySandbox } : {}),
      };
      log("mcp", "stage_blocked", { ...at, ...this.got }, this.task);
      this.stages.onHandoff?.(this, this.got);
      return { ok: true, text: "Noted. The task stops here and the user sees your reason. End your turn." };
    }
    this.got = { kind: "submitted", tool: tool as SubmitTool, value: checked.value };
    log("mcp", "stage_submit", at, this.task);
    this.stages.onHandoff?.(this, this.got);
    return { ok: true, text: `Received. Orbit takes it from here, so end your turn without further tool calls.` };
  }

  /** The session is over. Its link stops working. */
  close() {
    this.stages.revoke(this.token);
  }
}

/** Every open stage session's Grant, by token. The MCP server finds the caller's here. */
export class Stages {
  /** Where the MCP server listens, such as http://127.0.0.1:51234. Set when it starts. */
  base?: string;
  /** Runs a task's done checks for its worker, and says how they went. */
  onChecks?: (task: string) => Promise<string>;
  /** Takes each progress line a session posts. */
  onProgress?: (task: string, event: StageEvent) => void;
  /** Takes each hand-in as it arrives, so it can be saved before the turn ends. */
  onHandoff?: (grant: Grant, got: Handoff) => void;
  /** Takes each path that opens, such as /stage/<token>, so the supervisor can serve it. */
  onOpen?: (path: string) => void;
  /** Takes each path that's revoked. */
  onRevoke?: (path: string) => void;
  private grants = new Map<string, Grant>();

  /** Opens a session's grant. Its URL carries a token nobody can guess. */
  open(task: string, role: StageRole, session: string, context: GrantContext = {}): Grant {
    if (!this.base)
      throw new Error("Orbit's MCP server isn't running, so stage agents have nowhere to hand in their work.");
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    const grant = this.add(new Grant(token, task, role, session, context, this));
    log("mcp", "stage_open", { role, session, tool: grant.tool }, task);
    return grant;
  }

  /** Rebuilds a grant from its session's meta, with the same token, so its URL still works. Undefined when the meta has none. */
  restore({ grant: saved, label }: SessionMeta): Grant | undefined {
    if (!saved) return undefined;
    if (!this.base)
      throw new Error("Orbit's MCP server isn't running, so stage agents have nowhere to hand in their work.");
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

  private pathFor(token: string): string {
    return `/stage/${token}`;
  }

  find(token: string): Grant | undefined {
    return this.grants.get(token);
  }

  urlFor(token: string): string {
    return this.base + this.pathFor(token);
  }

  revoke(token: string) {
    if (this.grants.delete(token)) this.onRevoke?.(this.pathFor(token));
  }
}

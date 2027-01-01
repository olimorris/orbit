import type { Exec } from "./registry.ts";
import type { Role } from "../guard/commands.ts";

/**
 * What keeps one agent in bounds. Each agent has one of these, in the same file as the registry entry that points to it.
 * Shared code reads only this shape, so it never needs to know which agent it has (docs/adding-an-agent.md).
 *
 * It imports types only: src/agents/antigravity.ts also runs as a hook, on every tool call.
 */
export type Guard = {
  /** The roles it holds in. An agent whose guard covers only a reviewer is always read-only. */
  covers: "all" | "reviewer" | "none";
  /** What keeps the agent in bounds, for doctor: "kept by ...". */
  keptBy: string;
  /** What a reviewer's guard lets the agent do, for the message that refuses it another role. Has a general default. */
  limits?: string;
  /** Sets the agent's `mode` option to the session's access, and the session never starts without it. With read-only access, Orbit refuses edits at the permission request too. */
  setsModeToAccess?: boolean;
  /** The oldest version it holds on, when an older one ignores it without saying so. A session or probe on an older one never starts. */
  oldestVersion?: string;
  /** Spots a call to one of Orbit's own tools, for an agent whose permission requests don't say so in their title. */
  callsOrbit?(tool: unknown, input: unknown): boolean;
  /** What one process starts with. Called for each session, and with nothing for a probe, which gets no work. */
  lock?(session?: { owned: string[]; role: Role }): Lock;
  /** What it needs to work inside the sandbox (src/sandbox/sandbox.ts). An agent without this is never sandboxed. */
  sandbox?: SandboxNeeds;
  /**
   * The sandbox is all that holds it. It never starts outside one, for a session or a probe. Inside it, Orbit allows what it
   * asks permission for, apart from the forbidden commands: the sandbox stops the writes, and Orbit can't know how the
   * agent words a request.
   */
  onlySandbox?: true;
  /** The environment variables that can log the agent in. A sandboxed check gets none of them. */
  logins?: string[];
  /** Doctor's login check. It never signs in or sends a prompt. None: Orbit doesn't know how the agent logs in. */
  login?(on: { exec: Exec; repo: string }): Promise<Login>;
};

/** What locks one process. */
export type Lock = {
  args?: string[];
  env?: Record<string, string>;
  /** Settings for the session's `_meta`. Only an agent whose registry entry has `meta` reads them. */
  settings?: Record<string, unknown>;
  /** A mode made for this process alone. Taking it is the proof that the agent has the lock. */
  mode?: string;
  /** A prompt that proves the lock, sent before any work. */
  proof?: {
    /** What it proves, in the error when it doesn't: "guard hook is running". */
    that: string;
    prompt: string;
    /** What shows the lock held. Throws, saying why, when nothing does. */
    evidence(calledTool: boolean): object;
  };
  /** What changes in the sandbox's policy for this lock: the files its proof writes, and what the agent mustn't read. `reads` wins over `hides`. All take globs. */
  sandbox?: { writes?: string[]; hides?: string[]; reads?: string[] };
  /** Cleans up. Runs once the process has exited. */
  remove?(): void;
};

/**
 * What an agent needs inside the sandbox, found by a live run. Everything else is refused, so list only what the
 * agent's work or a resume fails without.
 */
export type SandboxNeeds = {
  /** The sites it reaches: its model and its login. */
  sites: string[];
  /**
   * The paths it writes outside its temp folder, such as where it saves the session. Never one that holds config or code:
   * that could run later, outside the sandbox. A `deny` wins over an `allow`. Both take globs. `make` is a folder Orbit makes
   * first, when the agent may write only the files in it.
   */
  writes?(session: {
    cwd: string /** The session it resumes. */;
    resume?: string /** It's a worker's. */;
    build?: boolean;
    /** It's the orchestrator's: it may write all of its own session's folder, and nothing of a session that was there before. */
    orchestrator?: boolean;
    /** The folders the user opened, by their real paths. One can hold where sessions are saved, so the others' have to be shut again. */
    opened?: string[];
    /** Every path has to be one that's there, never a glob: Linux mounts each. */
    exact?: boolean;
  }): { allow: string[]; deny?: string[]; make?: string | string[] };
  /**
   * Folders it may write in every session and probe, in full, that the user picked. They can hold the repo or Orbit's own
   * files, so the policy shuts those again.
   */
  folders?: string[];
  /** Where the user opens more, for the message that names what was refused. None: what it needs is fixed. */
  widenIn?: string;
  /** It can't check a site's certificate without macOS's trust service. This opens a way to leak data. */
  weakerNetwork?: boolean;
  /** It runs a server of its own on localhost. This opens every port there. A worker always has it, for the tests it runs. */
  localBinding?: boolean;
  /** It needs a terminal. */
  pty?: boolean;
  /** Settings for the session's `_meta`, such as turning its own sandbox off. */
  settings?: Record<string, unknown>;
  /**
   * What it tries by itself in every session and works without: writes to any path that starts with one of `paths`, and sites. A message to a worker or
   * in the chat about what was refused leaves these out, or they'd hide what its work was refused. `startSites` are left out only in its
   * first minute, because its work may need them too.
   */
  worksWithout?: WorksWithout;
};

export type WorksWithout = { paths: string[]; sites: string[]; startSites: string[] };

export type Login = { ok: boolean; detail: string; fix: string };

import type { Exec } from "../acp/agents.ts";
import type { Role } from "./commands.ts";

/**
 * What keeps one agent in bounds. Each agent has one of these in this folder, and its registry entry points to it. Shared
 * code reads only this shape, so it never needs to know which agent it has (docs/adding-an-agent.md).
 *
 * It imports types only: src/guard/antigravity.ts also runs as a hook, on every tool call.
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
  /** Doctor's login check. It never signs in or sends a prompt. */
  login(on: { exec: Exec; repo: string }): Promise<Login>;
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
  /** Cleans up. Runs once the process has exited. */
  remove?(): void;
};

export type Login = { ok: boolean; detail: string; fix: string };

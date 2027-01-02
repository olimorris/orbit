import type { Lock, SandboxNeeds } from "../agents/guard.ts";

/**
 * The sandbox contract (ADR 0095). Shared code says what a process may do, and each system decides how to hold it to that.
 * A system is one object that fills in `SandboxSystem`, and is listed in systems.ts.
 */
export interface SandboxSystem {
  /** Tries it for real: one write refused, one allowed. Says what to do when it fails. */
  check(sites: string[] | "any", env: Env): Promise<Health>;
  /** Puts a command in a sandbox of its own. env has to be the one that `check` was given. */
  start(command: string[], access: Access, env: Env): Box;
  /** What this system can't do of what was asked, each as a sentence. */
  gaps(access: Access): string[];
  /** Whether a program printed this because the system refused it something. */
  looksRefused(output: string): boolean;
  /** Which of these untracked files the sandbox made. */
  leftovers(worktree: string, untracked: string[]): string[];
  /** Why a worker inside couldn't make, write or replace a path its task owns. owned: all that it may edit. */
  explain(worktree: string, path: string, owned: string[]): PathProblem | undefined;
}

export type Env = Record<string, string | undefined>;

/** What one process may do. Every path is a real one, and one that may be written or read covers all that's in it. */
export type Access = {
  /** The folder it works in: a task's worktree, or a repo itself. It can read it, and write in it only what `build` says. */
  folder: string;
  /** Set for a worker and for a check. */
  build?: {
    /** What it may write in its folder, as the task has it. */
    owned: string[];
    /** A check ends soon, so it takes over nothing that a session made. */
    isCheck: boolean;
  };
  /** A temp folder that's there already. Unset, the process gets a new one. */
  temp?: string;
  /** Folders elsewhere that the user opened to it. */
  writable: string[];
  /** What it can never write, even inside a folder that's open. */
  shut: string[];
  /** Whether it reads all of Orbit's own state. Any other process reads nothing there but its own worktree. */
  readsState: boolean;
  /** What else it can't read. */
  hidden: string[];
  /** What it reads in Orbit's state besides its worktree. */
  readable: string[];
  /** Every site it reaches, its agent's own included. */
  sites: string[] | "any";
  /** GitHub is shut to it, because its writes there can't be refused. Otherwise it reads GitHub and changes nothing. */
  isGitHubShut: boolean;
  /** Ports of this computer it can connect to. */
  ports: number[];
  /** Sockets it can connect to, besides any it makes in its temp folder. Unset, it can't use one at all. */
  sockets?: string[];
  /** What its agent needs to work, and the files its lock uses. */
  agent: { needs: SandboxNeeds; lock?: Lock["sandbox"] };
  /** Set when its agent saves the session. resume: the saved one it carries on. */
  session?: { resume?: string; isOrchestrator: boolean };
  /** Whether someone is told what it's refused. */
  reportsRefusals: boolean;
};

/** One started sandbox. */
export type Box = {
  /** What to run in place of the command. */
  command: string[];
  /** Goes over the process's own environment. An undefined one is taken out of it. */
  env: Env;
  /** The process's temp folder. */
  tmp: string;
  /** What the agent must be told about how its files work in here. */
  agentNote?: string;
  /** Whether a file it may write was replaced from outside, such as by a rebase, so it can't write that one until it starts again. */
  isStale(): boolean;
  /** Calls report with each refusal from now on, in place of any earlier call. */
  onRefusal(report: (refusal: Refusal) => void): void;
  /** Takes one line the process printed on stderr. True when the sandbox wrote it, so it's no part of the process's own output. */
  takeLine(line: string): boolean;
  /** Whether what a failed tool printed is the only sign of a refusal. Always false where the sandbox reports each one. */
  isOnlySign(output: string): boolean;
  /** Waits until the refusals so far have been reported. */
  settled(): Promise<void>;
  /** Cleans up. Call it once the process has exited. The last refusals can still be reported after it. */
  close(): void;
};

/** One thing a process was refused. */
export type Refusal =
  | {
      kind: "write";
      path: string;
      /** The program that tried, with its process ID where that's known. */
      program: string;
      change: "create" | "delete" | "contents" | "times" | "other";
      /** It's shut for good, so no setting of the user's opens it. */
      isShut: boolean;
    }
  | { kind: "socket"; path: string; use: Use; isShut: boolean }
  /** port: unset when the system doesn't say. */
  | { kind: "port"; port?: number; use: Use }
  /** shutBecause: no setting opens it. "unreadable" means nobody can tell what it would send. */
  | { kind: "site"; host: string; port: string; shutBecause?: "access" | "unreadable" }
  /** Something the system does for programs. name: which, for one that's started. */
  | { kind: "service"; service: "address-lookup" | "certificate-check" | "log" }
  | { kind: "service"; service: "start"; name: string };

/** connect: to one that's there. listen: as a server of its own. */
type Use = "connect" | "listen";

/** Whether the sandbox works here. why and fix go in the chat and in doctor. */
export type Health =
  | {
      works: true;
      /** Why GitHub has to be shut to a process that should reach it. One that should reach any site then has only its agent's own. */
      githubClosed?: string;
    }
  | {
      works: false;
      reason: "platform" | "off" | "missing" | "node" | "failed";
      why: string;
      /** What to do about it. Unset when nothing would help. */
      fix?: string;
      /** How to check again after that. Unset when the fix does it. */
      recheck?: string;
    };

/** Why a worker couldn't make, write or replace a path, and what to own so that it can. Both are sentences for the user. */
export type PathProblem = { path: string; problem: string; advice: string };

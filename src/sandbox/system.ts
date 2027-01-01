import type { SandboxNeeds } from "../agents/guard.ts";
import { linux } from "./linux/linux.ts";
import { mac } from "./mac.ts";
import type { Exactly } from "./owned-policy.ts";
import type { Policy, SandboxCheck } from "./sandbox.ts";

/**
 * What differs between the systems the sandbox runs on (ADR 0092). Each system is one file that fills in `SandboxSystem`, and
 * is in `SYSTEMS` below. Everything else in this folder is shared, and asks `sandboxSystem()`.
 */

/** What the sandbox runs on. Tests change it, so none depends on the machine it runs on. */
export const machine: {
  platform: string;
  /** Where node is looked for. Default: the session's own PATH. */
  path?: string;
  /** Orbit's own folder, which srt is found from. Default: the running one. */
  root?: string;
  /** What reads the system's log of refusals. Default: the system's own program. */
  log?: string;
} = { platform: process.platform };

/** What a worker or a check may write in its folder, opened for as long as it runs. */
export type OpenBuild = {
  /** Everything it may write, its temp folder first. */
  allowWrite: (string | Exactly)[];
  /** What stays shut inside those. */
  denyWrite: Exactly[];
  /** Files srt needs beside the policy: each name, and what it holds as JSON. */
  filesBesidePolicy: Record<string, unknown>;
  /** Files Node loads into srt for a build alone. */
  srtImports: string[];
  /** What a worker has to know about its files here. Undefined when they work as they do outside. */
  workerNote: string | undefined;
  /** Whether a file it may write was replaced from outside, so it can't write that one. Undefined where that changes nothing. */
  moved: (() => boolean) | undefined;
  close(): void;
};

/** One refusal, as the system reported it. operation: macOS's name for it, such as "file-write-create". */
export type Report = { program: string; operation: string; what: string };

/** A system's own log of what the sandbox refused. */
export type RefusalLog = {
  /** How long the log is behind what it reports. */
  lateMs: number;
  /**
   * Reads the log until the function it returns is called. id: the session's, which tells its refusals from any other's.
   * mentions: a report is read only when it has one of these words. command: what reads the log, in place of the system's own.
   */
  watch(o: { id: string; mentions: string[]; command?: string; onReport: (report: Report) => void }): () => void;
};

/** Empty files the sandbox makes in a worktree, which aren't the task's. */
export type Placeholders = {
  isPlaceholder(worktree: string, file: string): boolean;
  /** Removes those among these untracked files. */
  remove(worktree: string, untracked: string[]): void;
};

/** One system's side of the sandbox. Every part is required, so a system that has none of something says so. */
export type SandboxSystem = {
  /** Node's name for it. */
  platform: NodeJS.Platform;
  /** Its name in a message. */
  name: string;

  /**
   * Whether srt mounts each path a policy opens. A policy then holds real paths and no patterns, and a worker can't replace a
   * file it owns by name.
   */
  mountsPaths: boolean;
  /** Opens what a build may write. cwd is a real path. isCheck: it ends soon, so it takes over nothing a session made. */
  openBuild(o: { cwd: string; owned: string[]; tmp: string; isCheck: boolean }): OpenBuild;
  /** The policy's fields that only this system reads. unixSockets: the paths to open, or undefined for none. */
  policyFields(asked: Pick<SandboxNeeds, "localBinding" | "weakerNetwork" | "pty"> & { unixSockets?: string[] }): {
    network: Pick<Policy["network"], "allowLocalBinding" | "allowUnixSockets">;
    top: Pick<Policy, "enableWeakerNetworkIsolation" | "allowPty">;
  };
  /** Whether a policy can open a Unix socket. */
  opensUnixSockets: boolean;

  /** Files Node loads into srt for every run, after the shared ones. */
  srtImports: string[];
  /** Orbit's other files that run inside the sandbox. No session may write them. */
  filesRunInside: string[];
  /** The session's command, with what it needs around it to reach these ports of this machine. */
  withPorts(command: string[], node: string, ports: number[]): string[];

  /** Undefined when the system reports nothing. What a build's tools print is then the only hint. */
  refusalLog: RefusalLog | undefined;
  /** What a program prints when the system refused it. */
  printedRefusal: RegExp;
  /** Ends "something it ran was refused", and starts with a space. Empty where the message names no system. */
  refusedBy: string;
  /** What a message calls this computer, after "this". */
  computer: string;

  /** Undefined where the sandbox makes none. */
  placeholders: Placeholders | undefined;

  /** What to do when srt is there and doesn't work. repair: how to repair Orbit's install. */
  fixFailedCheck(repair: string): string;
  /** Whether `orbit sandbox setup` can say what this machine is missing. */
  setupFindsMissing: boolean;
  /** What doctor and the chat add about sessions that run outside. Empty, or starts with a comma. */
  effectWhenOff: string;
  /** What doctor and the chat say to do after the fix. Empty, or starts with a space. */
  stepAfterFix(reason: Extract<SandboxCheck, { works: false }>["reason"]): string;
};

/** Every system the sandbox runs on. */
const SYSTEMS: SandboxSystem[] = [mac, linux];

const supportedSystem = () => SYSTEMS.find((system) => system.platform === machine.platform);

/** Whether the sandbox has been tested on this system. Nothing starts inside it anywhere else (checkSandbox). */
export const isSupported = () => supportedSystem() !== undefined;

/**
 * The system Orbit is on. Ask at each use, and never keep it from an import, because tests change it. On a system the sandbox
 * doesn't run on, it's the Mac's: shared code such as the git helpers still asks there, and the Mac's side makes no
 * placeholders and mounts nothing.
 */
export const sandboxSystem = (): SandboxSystem => supportedSystem() ?? mac;

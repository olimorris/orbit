// Opens a task's changed files in your own editor (E). A terminal editor takes over the screen until you quit it. One
// with its own window, and tmux, run beside Orbit.
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ProgramStatus } from "@opentui/core";
import { log, logError } from "../log.ts";
import type { Task } from "./model.ts";

/** A place in a file. path is from the worktree's root. */
export type Place = { path: string; line?: number };

/** What each hint says. The input's rule cuts a long one, so what matters comes first. */
export const READ_ONLY = "Orbit doesn't pick up edits made in your editor";
export const NO_EDITOR = "Set editor in ~/.config/orbit/config.json, or $EDITOR, to open files";

/** How an editor takes a file at a line. */
type Style = "nvim" | "plus" | "colon" | "goto" | "none";

/** Editors with a window of their own. They get the task's folder first. */
const WINDOWS: Record<string, Style> = {
  code: "goto",
  "code-insiders": "goto",
  codium: "goto",
  vscodium: "goto",
  cursor: "goto",
  windsurf: "goto",
  positron: "goto",
  kiro: "goto",
  trae: "goto",
  zed: "colon",
  zeditor: "colon",
  subl: "colon",
  sublime_text: "colon",
  mate: "none",
};
const TERMINALS: Record<string, Style> = {
  nvim: "nvim",
  vim: "plus",
  vi: "plus",
  nano: "plus",
  emacs: "plus",
  emacsclient: "plus",
  kak: "plus",
  micro: "plus",
  hx: "colon",
  helix: "colon",
};

/** Whether the command runs beside Orbit instead of taking over the screen. Its first word says. */
export const runsBeside = (command: string[]) => {
  const first = basename(command[0] ?? "");
  return first === "tmux" || Object.hasOwn(WINDOWS, first);
};

/** The first word that names an editor Orbit knows, as in `tmux split-window -h nvim`. */
const editorIn = (command: string[]) =>
  command.map((w) => basename(w)).find((n) => Object.hasOwn(WINDOWS, n) || Object.hasOwn(TERMINALS, n));

export const isNeovim = (command: string[]) => editorIn(command) === "nvim";

/** The whole command. files are absolute, and each is an argument of its own. script is one Neovim runs once it's up. */
export function editorArgs(
  command: string[],
  o: { folder: string; files: string[]; line?: number; script?: string },
): string[] {
  const name = editorIn(command);
  const window = !!name && Object.hasOwn(WINDOWS, name);
  const style = name ? (window ? WINDOWS[name]! : TERMINALS[name]!) : "none";
  const at = (file: string) => (o.line === undefined ? file : `${file}:${o.line}`);
  const plus = o.line === undefined ? [] : [`+${o.line}`];
  const args = [
    ...(window ? [o.folder] : []),
    ...(style === "nvim"
      ? ["-R", ...(o.script ? ["-S", o.script] : plus), "--", ...o.files]
      : style === "plus"
        ? [...plus, ...o.files]
        : style === "colon"
          ? o.files.map(at)
          : style === "goto" && o.line !== undefined
            ? ["--goto", ...o.files.map(at)]
            : o.files),
  ];
  // tmux reads a ; at the end of an argument as the end of its own command.
  return [...command, ...(basename(command[0]!) === "tmux" ? args.map((a) => a.replace(/;$/, "\\;")) : args)];
}

/** A task's files as they are in its worktree now, and one entry for each change in them. */
export type Changes = { files: string[]; entries: { path: string; line: number }[] };

/** Not a folder, a submodule or a link to nothing. */
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

async function git(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err.trim() || `git ${args[0]} exited with ${code}`);
  return out;
}

/**
 * What the task changed since base, committed or not, against the files in its worktree, so the line numbers are the
 * ones you see. Read from one git command, names NUL-separated, so an agent working meanwhile can't put the two out of step.
 */
export async function changesIn(worktree: string, base: string): Promise<Changes> {
  const start = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  const [diff, untracked] = await Promise.all([
    git(worktree, [
      "diff",
      "--raw",
      "-p",
      "-z",
      "-U0",
      "--inter-hunk-context=0",
      "--no-renames",
      "--irreversible-delete",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      start,
    ]),
    git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const found: Changes = { files: [], entries: [] };
  const add = (path: string, lines: number[]) => {
    if (found.files.includes(path) || !isFile(join(worktree, path))) return;
    found.files.push(path);
    found.entries.push(...lines.map((line) => ({ path, line })));
  };
  // ":<modes> <blobs> M\0path\0" for each file, an empty record, then a patch section for each in the same order.
  const records: { status: string; path: string }[] = [];
  let at = 0;
  const next = () => {
    const end = diff.indexOf("\0", at);
    const text = diff.slice(at, end);
    at = end + 1;
    return text;
  };
  while (diff[at] === ":") records.push({ status: next().at(-1)!, path: next() });
  // A line of the file starts with a sign, so only a section's own heading starts like this.
  const sections = diff
    .slice(at + 1)
    .split(/^(?=diff --git )/m)
    .filter((s) => s.startsWith("diff --git "));
  for (const { status, path } of records) {
    // A conflicted file has no section. A file that became a link, or a link a file, has two: gone, then new.
    const section = status === "U" ? "" : (sections.splice(0, status === "T" ? 2 : 1).at(-1) ?? "");
    if (status === "A" || status === "T") {
      add(path, [1]);
      continue;
    }
    // Lines only removed have no line of their own, so the entry is on the one now in their place.
    add(
      path,
      [...section.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map(
        ([, line, count]) => Number(line) + (count === "0" ? 1 : 0),
      ),
    );
  }
  for (const path of untracked.split("\0").filter(Boolean)) add(path, [1]);
  return found;
}

/** The Vim script that fills Neovim's quickfix list and goes to its first entry. It deletes itself, since a tmux split outlives this. */
export function quickfixScript(worktree: string, title: string, entries: Changes["entries"]): string {
  const text = (v: unknown) => `'${JSON.stringify(v).replaceAll("'", "''")}'`;
  const items = entries.map((e) => ({ filename: join(worktree, e.path), lnum: e.line, text: "changed" }));
  return (
    [
      `call setqflist([], ' ', {'title': json_decode(${text(title)}), 'items': json_decode(${text(items)})})`,
      ...(items.length ? ["silent! cfirst"] : []),
      "call delete(expand('<sfile>:p'))",
    ].join("\n") + "\n"
  );
}

/** What Orbit writes to the terminal outside a frame. While an editor has the screen, bytes are dropped and the last status waits. */
export function terminalWrites(d: {
  held: () => boolean;
  status: (s: ProgramStatus) => void;
  bytes: (b: string) => void;
}) {
  let last: ProgramStatus | undefined;
  return {
    status(s: ProgramStatus) {
      last = s;
      if (!d.held()) d.status(s);
    },
    bytes(b: string) {
      if (!d.held()) d.bytes(b);
    },
    /** The screen is Orbit's again. */
    back() {
      if (last) d.status(last);
    },
  };
}

/** How long an editor beside Orbit is watched for a failed start, in ms. */
const WATCH_MS = 5000;

export function createEditor(d: {
  renderer: { suspend(): Promise<void>; resume(): Promise<void> };
  /** The editor's command, read on each press. */
  command: () => string[] | undefined;
  hint: (text: string) => void;
  /** Why nothing can open now. */
  refuse?: () => string | undefined;
  /** The screen is Orbit's again. */
  onBack?: () => void;
  /** An open has ended, whichever way. */
  onIdle?: () => void;
}) {
  let busy = false;
  let hasScreen = false;
  let stopped = false;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let idle = Promise.resolve();
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** Gives the screen to the editor until it exits. Returns the line to show. */
  const takeOver = async (command: string[], cwd: string): Promise<string | undefined> => {
    let failed: string | undefined;
    hasScreen = true;
    try {
      await d.renderer.suspend();
      if (stopped) return undefined;
      child = Bun.spawn(command, { cwd, env: { ...process.env, PWD: cwd }, stdio: ["inherit", "inherit", "inherit"] });
      const code = await child.exited;
      if (code !== 0) failed = `${basename(command[0]!)} exited with ${code}. ${READ_ONLY}`;
    } catch (e) {
      logError("tui", "editor", e);
      failed = `Couldn't start ${command[0]}: ${why(e)}`;
    } finally {
      child = undefined;
      // Quitting closes the renderer itself, so it isn't drawn again first.
      if (!stopped) {
        try {
          await d.renderer.resume();
        } catch (e) {
          logError("tui", "editor_resume", e);
        }
        hasScreen = false;
        d.onBack?.();
      }
    }
    return failed ?? READ_ONLY;
  };

  /** Starts the editor on its own, with none of Orbit's terminal, so it outlives Orbit. */
  const startBeside = (command: string[], cwd: string): string => {
    try {
      const p = Bun.spawn(command, {
        cwd,
        env: { ...process.env, PWD: cwd },
        stdio: ["ignore", "ignore", "ignore"],
        detached: true,
      });
      p.unref();
      const since = Date.now();
      void p.exited.then((code) => {
        if (code !== 0 && !stopped && Date.now() - since < WATCH_MS)
          d.hint(`${basename(command[0]!)} exited with ${code}, so your files may not be open`);
      });
      return READ_ONLY;
    } catch (e) {
      logError("tui", "editor", e);
      return `Couldn't start ${command[0]}: ${why(e)}`;
    }
  };

  const launch = async (task: Pick<Task, "id" | "worktree" | "base">, at?: Place): Promise<string | undefined> => {
    const command = d.command();
    if (!command?.length) return NO_EDITOR;
    const { id, worktree } = task;
    if (!worktree || !existsSync(worktree)) return `${id} has no worktree, so there's nothing to open`;
    let changes: Changes;
    if (at) {
      if (!isFile(join(worktree, at.path))) return `${id} no longer has ${at.path}, so there's nothing to open`;
      changes = { files: [at.path], entries: [] };
    } else {
      if (!task.base) return `${id} has no changed file to open`;
      try {
        changes = await changesIn(worktree, task.base);
      } catch (e) {
        logError("tui", "editor_changes", e, id);
        return `Couldn't read what ${id} changed: ${why(e)}`;
      }
      if (!changes.files.length) return `${id} has no changed file to open`;
    }
    let script: string | undefined;
    try {
      if (!at && isNeovim(command)) {
        script = join(tmpdir(), `orbit-${crypto.randomUUID()}.vim`);
        writeFileSync(script, quickfixScript(worktree, `${id} changes`, changes.entries), { flag: "wx", mode: 0o600 });
      }
      const full = editorArgs(command, {
        folder: worktree,
        files: changes.files.map((f) => join(worktree, f)),
        line: at?.line,
        script,
      });
      const beside = runsBeside(command);
      log("tui", "editor", { editor: basename(command[0]!), files: changes.files.length, beside }, id);
      if (beside) {
        const said = startBeside(full, worktree);
        if (said === READ_ONLY) script = undefined;
        return said;
      }
      return await takeOver(full, worktree);
    } finally {
      // Left for an editor beside Orbit, which reads it later and deletes it.
      if (script) rmSync(script, { force: true });
    }
  };

  return {
    /** True while a terminal editor has the screen, so Orbit writes nothing to it. */
    get hasScreen() {
      return hasScreen;
    },
    /** True from the key press until the editor is closed, or has started beside Orbit. */
    get busy() {
      return busy;
    },
    /** Resolves once it isn't busy. */
    idle: () => idle,
    /** Opens every file the task changed, or only the one at `at`. */
    async open(task: Pick<Task, "id" | "worktree" | "base">, at?: Place): Promise<void> {
      if (busy || stopped) return;
      const refused = d.refuse?.();
      if (refused) return d.hint(refused);
      busy = true;
      const done = Promise.withResolvers<void>();
      idle = done.promise;
      try {
        const said = await launch(task, at);
        if (said && !stopped) d.hint(said);
      } catch (e) {
        logError("tui", "editor", e, task.id);
        d.hint(`Couldn't open your editor: ${why(e)}`);
      } finally {
        busy = false;
        done.resolve();
        d.onIdle?.();
      }
    },
    /** Orbit is quitting: closes a terminal editor, so it doesn't share the screen with your shell. */
    async stop(): Promise<void> {
      stopped = true;
      const p = child;
      if (!p) return;
      p.kill();
      await Promise.race([p.exited, Bun.sleep(1000)]);
    },
  };
}

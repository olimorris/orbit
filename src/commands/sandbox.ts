import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { sandboxFix } from "../acp/capability.ts";
import { machine, srtHelper, tryShippedSrt, type SandboxCheck } from "../guard/sandbox.ts";
import { attached } from "./apparmor.ts";

/**
 * orbit sandbox setup and undo (ADR 0071): gets an Ubuntu machine ready for srt, and takes that back. Only a person at a
 * terminal runs them. Neither ever changes the kernel's own setting. They turn the sandbox on for nobody: checkSandbox
 * still answers no on Linux.
 */

/** What srt looks for on PATH on Linux, and the package each is in. */
const PROGRAMS = [
  ["bwrap", "bubblewrap"],
  ["socat", "socat"],
  ["rg", "ripgrep"],
] as const;
/** The only bwrap a profile is written for. Only root can change it. */
const BWRAP = "/usr/bin/bwrap";
const RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const HELP = "https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#orbit-sandbox-setup-fails";

/** The profile setup adds. A program that bwrap starts stays in it, so srt's helper needs none of its own (docs/findings.md, T379). */
export const PROFILE = `# Added by \`orbit sandbox setup\`. \`orbit sandbox undo\` removes it.
# It lets bwrap make a user namespace, which Orbit's sandbox needs. It limits nothing.
# Any program can start bwrap to get the same permission.
abi <abi/4.0>,
include <tunables/global>

profile orbit-bwrap ${BWRAP} flags=(unconfined) {
  userns,
}
`;

/** Everything the two commands touch outside this file. Tests pass a fake. */
export type System = {
  platform: string;
  /** Whether a person is at a terminal. */
  terminal: boolean;
  uid: number;
  home: string;
  /** AppArmor's folder of profiles. */
  profiles: string;
  /** Whether AppArmor stops a program with no profile making a user namespace. */
  restricted: boolean;
  /** srt's helper, when it's there. */
  helper?: string;
  /** Where a program is on PATH, with links followed. */
  find(program: string): string | undefined;
  /** Runs a command that changes nothing, without sudo. */
  read(command: string[]): Promise<{ ok: boolean; out: string }>;
  /** Runs a command with sudo, attached to the terminal, and gives its exit code. */
  sudo(command: string[]): Promise<number>;
  check(): Promise<SandboxCheck>;
  ask(question: string): string | null;
  say(text: string): void;
};

const find = (program: string) => {
  const at = Bun.which(program, { PATH: machine.path ?? process.env.PATH ?? "" });
  try {
    return at ? realpathSync(at) : undefined;
  } catch {
    return undefined;
  }
};

export const thisSystem = (): System => ({
  platform: machine.platform,
  terminal: !!process.stdin.isTTY && !!process.stdout.isTTY,
  uid: process.getuid?.() ?? -1,
  home: homedir(),
  profiles: "/etc/apparmor.d",
  restricted: (() => {
    try {
      return readFileSync(RESTRICTION, "utf8").trim() === "1";
    } catch {
      return false;
    }
  })(),
  helper: srtHelper(),
  find,
  async read(command) {
    try {
      const p = Bun.spawn(command, {
        env: { ...process.env, LC_ALL: "C" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const out = await new Response(p.stdout).text();
      return { ok: (await p.exited) === 0, out };
    } catch {
      return { ok: false, out: "" };
    }
  },
  async sudo(command) {
    try {
      return await Bun.spawn(["sudo", ...command], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
    } catch {
      return 127;
    }
  },
  check: () => tryShippedSrt(),
  ask: (question) => prompt(question),
  say: (text) => console.log(text),
});

const list = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");
const are = (items: string[]) => `${list(items)} ${items.length === 1 ? "is" : "are"}`;
const missing = (at: (program: string) => string | undefined) =>
  PROGRAMS.filter(([program]) => !at(program)).map(([, name]) => name);
const shown = (command: string[]) =>
  ["sudo", ...command].map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" ");
const yes = (answer: string | null) => answer?.trim().toLowerCase() === "yes";

/** Whether this Linux machine could run srt, for doctor. It turns nothing on. */
export async function linuxReady(): Promise<{ ready: true } | { ready: false; why: string }> {
  const gone = missing(find);
  if (gone.length) return { ready: false, why: `${are(gone)} missing` };
  const check = await tryShippedSrt();
  return check.works ? { ready: true } : { ready: false, why: check.why };
}

/** What setup added, so undo removes that and nothing else. Written before each step, so one that's cut short is in it. */
type Added = { packages: string[]; profile?: { text: string; loaded: boolean } };
const recordOf = (sys: System) => join(sys.home, ".config/orbit/sandbox-setup.json");
/** A package's name as apt has it. Anything else in the file, such as an option, is dropped. */
const PACKAGE = /^[a-z0-9][a-z0-9+.-]*$/;

function readAdded(sys: System): Added {
  if (!existsSync(recordOf(sys))) return { packages: [] };
  let saved: any;
  try {
    saved = JSON.parse(readFileSync(recordOf(sys), "utf8"));
  } catch {
    throw new Error(`Orbit can't read ${recordOf(sys)}, which says what setup added. Nothing was changed.`);
  }
  const packages = (Array.isArray(saved?.packages) ? saved.packages : []).filter(
    (p: unknown) => typeof p === "string" && PACKAGE.test(p),
  );
  return {
    packages,
    ...(typeof saved?.profile?.text === "string"
      ? { profile: { text: saved.profile.text, loaded: saved.profile.loaded === true } }
      : {}),
  };
}

function saveAdded(sys: System, added: Added) {
  const file = recordOf(sys);
  if (!added.packages.length && !added.profile) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(added, null, 2) + "\n");
}

/** What apt would do, by asking it to pretend. The same arguments then do it. */
async function pretend(sys: System, args: string[]) {
  const r = await sys.read(["apt-get", "-s", ...args]);
  const names = (pattern: RegExp) => [...r.out.matchAll(pattern)].map((m) => m[1]!.replace(/:.*/, ""));
  return {
    ok: r.ok,
    adds: names(/^Inst (\S+) \(/gm),
    updates: names(/^Inst (\S+) \[/gm),
    removes: names(/^Remv (\S+)/gm),
  };
}

async function installed(sys: System, packages: string[]) {
  if (!packages.length) return [];
  // It fails when one is unknown, and still lists the rest.
  const { out } = await sys.read(["dpkg-query", "-W", "-f", "${Package} ${db:Status-Status}\\n", ...packages]);
  const there = new Set(
    out
      .split("\n")
      .filter((l) => l.endsWith(" installed"))
      .map((l) => l.split(" ")[0]!),
  );
  return packages.filter((p) => there.has(p));
}

type Found = { file: string; name: string; off: boolean };
/** The profiles that apply to a program, in any file of AppArmor's folder, and the files that can't be read. */
function profilesFor(sys: System, programs: string[]): { found: Found[]; unread: string[] } {
  const files = new Map<string, string>(),
    unread: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      if (existsSync(dir)) unread.push(dir);
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      // These only name profiles that are elsewhere in the folder.
      if (dir === sys.profiles && /^(disable|force-complain|cache|cache\.d)$/.test(entry)) continue;
      try {
        if (statSync(path).isDirectory()) walk(path);
        else files.set(path, readFileSync(path, "utf8"));
      } catch (e) {
        // A link to nothing has no profile in it.
        if ((e as { code?: string }).code !== "ENOENT") unread.push(path);
      }
    }
  };
  walk(sys.profiles);
  const found = attached(files, programs).map(({ file, name }) => ({
    file,
    name,
    off: existsSync(join(sys.profiles, "disable", relative(sys.profiles, file))),
  }));
  return { found, unread };
}

type Step = { why: string; command: string[]; run(): Promise<{ ok: boolean; note?: string }>; done: string };

/** Prints a plan's steps, so what's shown is what runs. */
const showSteps = (sys: System, steps: Step[]) =>
  steps.forEach((s, i) => sys.say(`  ${i + 1}. ${s.why}\n     ${shown(s.command)}\n`));

/** Runs each step, and stops at the first that fails, saying what was and wasn't changed. */
async function runSteps(sys: System, steps: Step[]): Promise<boolean> {
  for (const [i, step] of steps.entries()) {
    const r = await step.run();
    if (r.ok) continue;
    sys.say(`\nThis step failed: ${shown(step.command)}`);
    if (r.note) sys.say(r.note);
    sys.say(
      i
        ? `Changed: ${steps
            .slice(0, i)
            .map((s) => s.done)
            .join(", ")}.`
        : "No earlier step changed anything.",
    );
    if (i + 1 < steps.length)
      sys.say(
        `Not done: ${steps
          .slice(i + 1)
          .map((s) => shown(s.command))
          .join(", ")}.`,
      );
    return false;
  }
  return true;
}

function refused(sys: System, command: "setup" | "undo"): boolean {
  if (!sys.terminal)
    sys.say(`orbit sandbox ${command} has to ask you first. Run it yourself in a terminal. Nothing was changed.`);
  else if (sys.platform === "linux" && sys.uid === 0)
    sys.say(
      `Run orbit sandbox ${command} as yourself, not as root or with sudo. It uses sudo for the steps that need it. Nothing was changed.`,
    );
  else return false;
  return true;
}

const OUTSIDE = "Agents on Linux still run outside it, until a real agent has been tested in it.";

/** Sets the machine up. Gives the exit code: 0 only when the sandbox works. */
export async function sandboxSetup(sys: System): Promise<number> {
  const { say } = sys;
  if (refused(sys, "setup")) return 1;
  if (sys.platform === "darwin") {
    const check = await sys.check();
    say(
      check.works
        ? "The sandbox works. Nothing is needed on a Mac."
        : `The sandbox doesn't work: ${check.why}.\n${sandboxFix(check)}`,
    );
    return check.works ? 0 : 1;
  }
  if (sys.platform !== "linux") {
    say("Orbit's sandbox runs on macOS and Linux only. Nothing was changed.");
    return 1;
  }

  const gone = missing(sys.find),
    before = await sys.check();
  if (before.works && !gone.length) {
    say(`The sandbox works on this machine. Nothing to change.\n${OUTSIDE}`);
    return 0;
  }
  // No change to the system helps with these, so none is made.
  if (!before.works && (before.reason === "missing" || before.reason === "node")) {
    say(
      `The sandbox can't run: ${before.why}.\n${sandboxFix(before)}\nNothing was changed. Run orbit sandbox setup again after that.`,
    );
    return 1;
  }

  const profile = join(sys.profiles, "orbit-bwrap"),
    added = readAdded(sys);
  const bwrap = sys.find("bwrap") ?? BWRAP;
  const { found, unread } = profilesFor(sys, [bwrap]);
  const ours = found.some((f) => f.file === profile) && readFileSync(profile, "utf8") === PROFILE;
  const theirs = found.filter((f) => f.file !== profile || !ours);
  const helpers = sys.helper
    ? profilesFor(sys, [sys.helper]).found.filter((f) => !theirs.some((t) => t.file === f.file && t.name === f.name))
    : [];
  const left = [
    ...theirs.map((f) => ({ ...f, program: bwrap })),
    ...helpers.map((f) => ({ ...f, program: sys.helper! })),
  ];
  for (const f of left)
    say(
      `${f.file} already has an AppArmor profile for ${f.program}, named ${f.name}${f.off ? ". It's turned off" : ""}. Orbit leaves it as it is.`,
    );

  /** Says it doesn't work and why, with what's most likely behind it. */
  const fails = (why: string) => {
    say(`\nThe sandbox doesn't work on this machine: ${why}.`);
    if (left.length)
      say(
        `The AppArmor profile in ${list([...new Set(left.map((f) => f.file))])} may be what stops it. Orbit won't change that file. What to do with it is up to you.`,
      );
    else if (ours)
      say(
        "Orbit's own AppArmor profile is in place. To add it again, run orbit sandbox undo and then orbit sandbox setup.",
      );
    say(`See ${HELP}`);
    return 1;
  };

  if (!sys.find("apt-get")) {
    say("Orbit can only set a machine up with apt, which this one doesn't have. Nothing was changed.");
    return fails(gone.length ? `${are(gone)} missing` : before.works ? "it couldn't be checked" : before.why);
  }

  const steps: Step[] = [],
    notes: string[] = [];
  if (gone.length) {
    const args = ["install", "--no-install-recommends", ...gone];
    const plan = await pretend(sys, args);
    if (!plan.ok || plan.removes.length) {
      say(
        plan.ok
          ? `apt would remove ${list(plan.removes)} to install ${list(gone)}, so Orbit won't. Nothing was changed.`
          : `apt can't install ${list(gone)}. Its package lists may be out of date: run \`sudo apt-get update\`, then orbit sandbox setup again. Nothing was changed.`,
      );
      return 1;
    }
    const extra = plan.adds.filter((p) => !(gone as string[]).includes(p));
    if (extra.length) notes.push(`apt also installs ${list(extra)}, which they need.`);
    if (plan.updates.length) notes.push(`apt also updates ${list(plan.updates)}. Undo doesn't take that back.`);
    const command = ["apt-get", args[0]!, "-y", ...args.slice(1)];
    steps.push({
      why: `Install what the sandbox runs on: ${list(gone)}`,
      command,
      done: `installed ${list(gone)}`,
      async run() {
        const had = added.packages;
        added.packages = [...new Set([...had, ...plan.adds])];
        saveAdded(sys, added);
        const code = await sys.sudo(command);
        const now = await installed(sys, plan.adds);
        added.packages = [...new Set([...had, ...now])];
        saveAdded(sys, added);
        const still = missing(sys.find);
        if (code !== 0) return { ok: false, note: now.length ? `It installed ${list(now)}.` : "It installed nothing." };
        return still.length
          ? { ok: false, note: `apt finished, but ${are(still)} still not on your PATH.` }
          : { ok: true };
      },
    });
  }

  const load: Step = {
    why: "Load the profile now. The system loads it by itself after a restart",
    command: ["apparmor_parser", "-r", profile],
    done: "loaded the profile",
    async run() {
      added.profile = { text: PROFILE, loaded: true };
      saveAdded(sys, added);
      if ((await sys.sudo(load.command)) === 0) return { ok: true };
      added.profile.loaded = false;
      saveAdded(sys, added);
      return {
        ok: false,
        note: `The profile is at ${profile} and isn't loaded. To remove it, run orbit sandbox undo.`,
      };
    },
  };
  if (sys.restricted && !theirs.length) {
    if (unread.length) {
      say(
        `Orbit can't read ${list(unread)}, so it can't tell whether bwrap already has an AppArmor profile. Nothing was changed.`,
      );
      return 1;
    }
    if (bwrap !== BWRAP) {
      say(
        `The bwrap on your PATH is ${bwrap}. Orbit only writes a profile for ${BWRAP}, which only root can change. Put that one first on your PATH, or remove the other. Nothing was changed.`,
      );
      return 1;
    }
    if (ours && !added.profile?.loaded) steps.push(load);
    else if (!ours) {
      // Named now so the exact command can be shown. It's made only after a yes.
      const draft = join(tmpdir(), `orbit-bwrap-${randomUUID()}`);
      const command = ["install", "-o", "root", "-g", "root", "-m", "644", draft, profile];
      steps.push(
        {
          why: `Add an AppArmor profile for ${BWRAP} at ${profile}`,
          command,
          done: `added ${profile}`,
          async run() {
            const there = () => {
              try {
                return !!lstatSync(profile);
              } catch {
                return false;
              }
            };
            if (there())
              return { ok: false, note: `${profile} has appeared since you were asked, so Orbit left it alone.` };
            try {
              writeFileSync(draft, PROFILE, { flag: "wx", mode: 0o600 });
              added.profile = { text: PROFILE, loaded: false };
              saveAdded(sys, added);
              const code = await sys.sudo(command);
              // Read back before it's loaded: another program could have changed the draft.
              const same = there() && readFileSync(profile, "utf8") === PROFILE;
              if (!there()) {
                delete added.profile;
                saveAdded(sys, added);
              }
              return code === 0 && same
                ? { ok: true }
                : {
                    ok: false,
                    note: there()
                      ? `${profile} is there, but it isn't what Orbit wrote. It isn't loaded. Check it and delete it yourself.`
                      : `${profile} wasn't added.`,
                  };
            } finally {
              rmSync(draft, { force: true });
            }
          },
        },
        load,
      );
      notes.push(
        `The full text of ${profile}:\n\n${PROFILE.trimEnd().replace(/^(?=.)/gm, "    ")}\n`,
        "This profile gives something away: any program on this machine could then use bwrap to get the same permission, a user namespace with its own admin rights. AppArmor holds that back today because it has been used to attack the kernel.",
      );
    }
  }
  if (!steps.length) return fails(before.works ? "it couldn't be checked" : before.why);

  say("\nTo get this machine ready for Orbit's sandbox, Orbit will run:\n");
  showSteps(sys, steps);
  for (const n of notes) say(n);
  say(
    `\nThey need sudo because only root can ${[gone.length && "install packages", steps.includes(load) && "change AppArmor's profiles"].filter(Boolean).join(" and ")}. sudo asks for your password itself, and Orbit never sees it.`,
  );
  say("orbit sandbox undo takes these back.");
  if (!yes(sys.ask("\nType yes to make these changes:"))) {
    say("Nothing was changed.");
    return 1;
  }
  if (!(await runSteps(sys, steps))) {
    say(`See ${HELP}`);
    return 1;
  }

  say(`\nDone: ${steps.map((s) => s.done).join(", ")}. Checking the sandbox...`);
  const after = await sys.check();
  if (!after.works) return fails(after.why);
  say(`The sandbox works on this machine.\n${OUTSIDE}`);
  return 0;
}

/** Of these packages, the ones that can go without taking anything else with them. Undefined when apt can't say. */
async function removable(sys: System, packages: string[]): Promise<string[] | undefined> {
  let go = packages;
  while (go.length) {
    const others = async (some: string[]) => {
      const r = await pretend(sys, ["remove", "--no-auto-remove", ...some]);
      return r.ok ? [...r.removes, ...r.adds, ...r.updates].filter((p) => !go.includes(p)) : undefined;
    };
    const all = await others(go);
    if (!all) return undefined;
    if (!all.length) return go;
    const alone: string[] = [];
    for (const p of go) if ((await others([p]))?.length === 0) alone.push(p);
    if (alone.length === go.length) return [];
    go = alone;
  }
  return go;
}

/** Takes back what setup added. Gives the exit code. */
export async function sandboxUndo(sys: System): Promise<number> {
  const { say } = sys;
  if (refused(sys, "undo")) return 1;
  if (sys.platform !== "linux") {
    say("Nothing to undo. orbit sandbox setup only changes Linux.");
    return 0;
  }
  const added = readAdded(sys),
    profile = join(sys.profiles, "orbit-bwrap"),
    steps: Step[] = [];

  if (added.profile) {
    let text: string | undefined;
    try {
      text = readFileSync(profile, "utf8");
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") {
        say(`Orbit can't read ${profile}, so it stays.`);
        text = "";
      }
    }
    if (text === undefined) {
      delete added.profile;
      saveAdded(sys, added);
    } else if (text !== added.profile.text) {
      if (text) say(`${profile} has been edited since setup added it, so it stays.`);
    } else {
      const unload = ["apparmor_parser", "-R", profile],
        remove = ["rm", profile];
      if (added.profile.loaded)
        steps.push({
          why: "Unload the AppArmor profile",
          command: unload,
          done: "unloaded the profile",
          async run() {
            if ((await sys.sudo(unload)) !== 0) return { ok: false };
            added.profile!.loaded = false;
            saveAdded(sys, added);
            return { ok: true };
          },
        });
      steps.push({
        why: "Delete the profile",
        command: remove,
        done: `deleted ${profile}`,
        async run() {
          if ((await sys.sudo(remove)) !== 0) return { ok: false };
          delete added.profile;
          saveAdded(sys, added);
          return { ok: true };
        },
      });
    }
  }

  const there = await installed(sys, added.packages);
  if (there.length !== added.packages.length) {
    added.packages = there;
    saveAdded(sys, added);
  }
  const go = await removable(sys, there),
    kept = there.filter((p) => !go?.includes(p));
  if (kept.length)
    say(
      go
        ? `${are(kept)} needed by something installed since, so ${kept.length === 1 ? "it stays" : "they stay"}.`
        : `apt can't say what removing ${list(kept)} would do, so ${kept.length === 1 ? "it stays" : "they stay"}.`,
    );
  if (go?.length) {
    const command = ["apt-get", "remove", "-y", "--no-auto-remove", ...go];
    steps.push({
      why: `Remove what setup installed: ${list(go)}`,
      command,
      done: `removed ${list(go)}`,
      async run() {
        const code = await sys.sudo(command);
        added.packages = await installed(sys, added.packages);
        saveAdded(sys, added);
        const still = go.filter((p) => added.packages.includes(p));
        return code === 0 && !still.length
          ? { ok: true }
          : { ok: false, note: still.length ? `${are(still)} still installed.` : undefined };
      },
    });
  }

  if (!steps.length) {
    say("Nothing to undo.");
    return 0;
  }
  say("\nTo take back what orbit sandbox setup added, Orbit will run:\n");
  showSteps(sys, steps);
  say(
    "They need sudo because only root can change the system. sudo asks for your password itself, and Orbit never sees it.",
  );
  if (!yes(sys.ask("\nType yes to remove these:"))) {
    say("Nothing was changed.");
    return 0;
  }
  if (!(await runSteps(sys, steps))) return 1;
  say(`\nDone: ${steps.map((s) => s.done).join(", ")}.`);
  return 0;
}

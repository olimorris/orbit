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
import { srtHelper, tryShippedSrt, type SandboxCheck } from "../sandbox/sandbox.ts";
import { machine } from "../sandbox/system.ts";
import { attached } from "../sandbox/linux/apparmor.ts";

/**
 * orbit sandbox setup and undo (ADR 0071): gets an Ubuntu machine ready for srt, and takes that back. Only a person at a
 * terminal runs them. Neither ever changes the kernel's own setting. Once the check passes, every session
 * and check starts inside (ADR 0084).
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
# Lets bwrap create user namespaces, which Orbit's sandbox needs.
abi <abi/4.0>,
include <tunables/global>

profile orbit-bwrap ${BWRAP} flags=(unconfined) {
  userns,
}
`;
/** Every text setup has ever added. A machine keeps the one it got, so when PROFILE changes, add its old text here. */
const PROFILES = [
  PROFILE,
  `# Added by \`orbit sandbox setup\`. \`orbit sandbox undo\` removes it.
# It lets bwrap make a user namespace, which Orbit's sandbox needs. It limits nothing.
# Any program can start bwrap to get the same permission.
abi <abi/4.0>,
include <tunables/global>

profile orbit-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
`,
];

/** Everything the two commands touch outside this file. Tests pass a fake. */
export type System = {
  platform: string;
  /** Whether a person is at a terminal. */
  terminal: boolean;
  /** Whether to print style codes. */
  colour: boolean;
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
  colour: !!process.stdout.isTTY && !process.env.NO_COLOR,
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
/** A command on a line of its own, indented, with a blank line on each side once it's printed. */
const block = (sys: System, command: string) => `\n    ${sys.colour ? `\x1b[1m${command}\x1b[0m` : command}\n`;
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
    throw new Error(`Orbit can't read ${recordOf(sys)}, which records what setup added. Nothing was changed.`);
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

type Step = {
  /** What the command is for. Left out when the step before it already says. */
  why?: string;
  command: string[];
  /** Something the command doesn't show, printed below it. */
  also?: string;
  run(): Promise<{ ok: boolean; note?: string }>;
  done: string;
};

/** Prints a plan's steps, so what's shown is what runs. */
function showSteps(sys: System, steps: Step[]) {
  sys.say("\nOrbit will run these commands.\n");
  for (const s of steps) {
    const command = block(sys, shown(s.command));
    // With no label, the step before has already printed the blank line above.
    sys.say(s.why ? `${s.why}:\n${command}` : command.slice(1));
    if (s.also) sys.say(`${s.also}\n`);
  }
}

/** Runs each step, and stops at the first that fails, saying what was and wasn't changed. */
async function runSteps(sys: System, steps: Step[]): Promise<boolean> {
  for (const [i, step] of steps.entries()) {
    const r = await step.run();
    if (r.ok) continue;
    sys.say(`\nThis step failed:\n${block(sys, shown(step.command))}`);
    if (r.note) sys.say(r.note);
    sys.say(
      i
        ? `Completed: ${steps
            .slice(0, i)
            .map((s) => s.done)
            .join(", ")}.`
        : "No other changes were made.",
    );
    if (i + 1 < steps.length)
      sys.say(
        `Not run:\n${steps
          .slice(i + 1)
          .map((s) => block(sys, shown(s.command)))
          .join("")}`,
      );
    return false;
  }
  return true;
}

function refused(sys: System, command: "setup" | "undo"): boolean {
  if (!sys.terminal)
    sys.say(`\`orbit sandbox ${command}\` needs a terminal to ask for confirmation. Nothing was changed.`);
  else if (sys.platform === "linux" && sys.uid === 0)
    sys.say(`Run \`orbit sandbox ${command}\` as your own user, not as root or with sudo. Nothing was changed.`);
  else return false;
  return true;
}

const INSIDE = "Agents and checks run inside it from their next start.";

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
    say(`The sandbox works on this machine. Nothing to change.\n${INSIDE}`);
    return 0;
  }
  // No change to the system helps with these, so none is made.
  if (!before.works && (before.reason === "missing" || before.reason === "node")) {
    say(
      `The sandbox can't run: ${before.why}.\n${sandboxFix(before)}\nThen run \`orbit sandbox setup\` again. Nothing was changed.`,
    );
    return 1;
  }

  const profile = join(sys.profiles, "orbit-bwrap"),
    added = readAdded(sys);
  const bwrap = sys.find("bwrap") ?? BWRAP;
  const { found, unread } = profilesFor(sys, [bwrap]);
  /** The text of the profile that's there, when it's one of Orbit's. */
  const ours = found.some((f) => f.file === profile)
    ? PROFILES.find((text) => text === readFileSync(profile, "utf8"))
    : undefined;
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
      `${f.file} already has an AppArmor profile for ${f.program}, named ${f.name}${f.off ? ". It's disabled" : ""}. Orbit won't change it.`,
    );

  /** Says it doesn't work and why, with what's most likely behind it. */
  const fails = (why: string) => {
    say(`\nThe sandbox doesn't work on this machine: ${why}.`);
    if (left.length) say(`The AppArmor profile in ${list([...new Set(left.map((f) => f.file))])} may be blocking it.`);
    else if (ours)
      say(
        "Orbit's own AppArmor profile is installed. To reinstall it, run `orbit sandbox undo`, then `orbit sandbox setup`.",
      );
    say(`See ${HELP}`);
    return 1;
  };

  if (!sys.find("apt-get")) {
    say("Orbit can only set up a Linux machine that has apt. Nothing was changed.");
    return fails(gone.length ? `${are(gone)} missing` : before.works ? "it couldn't be checked" : before.why);
  }

  const steps: Step[] = [];
  let updates: string[] = [];
  if (gone.length) {
    const args = ["install", "--no-install-recommends", ...gone];
    const plan = await pretend(sys, args);
    if (!plan.ok || plan.removes.length) {
      say(
        plan.ok
          ? `apt would remove ${list(plan.removes)} to install ${list(gone)}, so setup stopped. Nothing was changed.`
          : `apt can't install ${list(gone)}. Nothing was changed.\nIf its package lists are out of date, update them and run \`orbit sandbox setup\` again:\n${block(sys, "sudo apt-get update")}`,
      );
      return 1;
    }
    const extra = plan.adds.filter((p) => !(gone as string[]).includes(p));
    updates = plan.updates;
    const also = [extra.length && `installs ${list(extra)}`, updates.length && `updates ${list(updates)}`].filter(
      Boolean,
    );
    const command = ["apt-get", args[0]!, "-y", ...args.slice(1)];
    steps.push({
      why: "Install the sandbox's dependencies",
      command,
      also: also.length ? `apt also ${also.join(", and ")}.` : undefined,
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
        if (code !== 0)
          return { ok: false, note: now.length ? `apt installed ${list(now)}.` : "apt installed nothing." };
        return still.length
          ? { ok: false, note: `apt finished, but ${are(still)} still not on your PATH.` }
          : { ok: true };
      },
    });
  }

  const load: Step = {
    why: "Load the AppArmor profile",
    command: ["apparmor_parser", "-r", profile],
    done: "loaded the profile",
    async run() {
      // What's in the file, which can be an older text. Undo compares the two.
      added.profile = { text: ours ?? PROFILE, loaded: true };
      saveAdded(sys, added);
      if ((await sys.sudo(load.command)) === 0) return { ok: true };
      added.profile.loaded = false;
      saveAdded(sys, added);
      return {
        ok: false,
        note: `${profile} isn't loaded. \`orbit sandbox undo\` removes it.`,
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
        `The bwrap on your PATH is ${bwrap}. Orbit only adds a profile for ${BWRAP}. Put /usr/bin first on your PATH, or remove the other bwrap. Nothing was changed.`,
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
          why: "Add an AppArmor profile that lets bwrap create user namespaces",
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
              return {
                ok: false,
                note: `${profile} was created while Orbit waited for your answer, so Orbit left it alone.`,
              };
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
                      ? `${profile} doesn't match what Orbit wrote, so it wasn't loaded. Check it, then delete it yourself.`
                      : `${profile} wasn't added.`,
                  };
            } finally {
              rmSync(draft, { force: true });
            }
          },
        },
        load,
      );
    }
  }
  if (!steps.length) return fails(before.works ? "it couldn't be checked" : before.why);

  showSteps(sys, steps);
  if (steps.includes(load) && !ours) {
    say(`Contents of ${profile}:\n\n${PROFILE.trimEnd().replace(/^(?=.)/gm, "    ")}\n`);
    say(
      "With this profile, any program could create unprivileged user namespaces through bwrap. Ubuntu restricts them because they've been used in kernel attacks.\n",
    );
  }
  say(
    `\`orbit sandbox undo\` reverts these changes${updates.length ? `, except the update${updates.length === 1 ? "" : "s"} to ${list(updates)}` : ""}.`,
  );
  if (!yes(sys.ask("\nType yes to make these changes:"))) {
    say("Nothing was changed.");
    return 1;
  }
  if (!(await runSteps(sys, steps))) {
    say(`See ${HELP}`);
    return 1;
  }

  say("\nDone. Checking the sandbox...");
  const after = await sys.check();
  if (!after.works) return fails(after.why);
  say(`The sandbox works on this machine.\n${INSIDE}`);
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

/** Reverts what setup added. Gives the exit code. */
export async function sandboxUndo(sys: System): Promise<number> {
  const { say } = sys;
  if (refused(sys, "undo")) return 1;
  if (sys.platform !== "linux") {
    say("Nothing to undo. `orbit sandbox setup` only makes changes on Linux.");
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
          why: "Unload and delete the AppArmor profile",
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
        why: added.profile.loaded ? undefined : "Delete the AppArmor profile",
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
      why: "Remove the packages that setup installed",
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
  showSteps(sys, steps);
  if (!yes(sys.ask("Type yes to remove these:"))) {
    say("Nothing was changed.");
    return 0;
  }
  if (!(await runSteps(sys, steps))) return 1;
  say("\nDone.");
  return 0;
}

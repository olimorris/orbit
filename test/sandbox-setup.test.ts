// orbit sandbox setup and undo (ADR 0071), on a pretend Ubuntu: nothing here needs Linux, sudo or a working sandbox.
import { expect, onTestFinished, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxLine } from "../src/acp/capability.ts";
import { killAgents, startAgent } from "../src/acp/session.ts";
import { attached } from "../src/commands/apparmor.ts";
import { linuxReady, PROFILE, sandboxSetup, sandboxUndo, thisSystem, type System } from "../src/commands/sandbox.ts";
import { forbiddenCommand } from "../src/guard/commands.ts";
import { checkSandbox, tryShippedSrt, type SandboxCheck } from "../src/guard/sandbox.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";

const temp = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const PROGRAM: Record<string, string> = {
  bubblewrap: "/usr/bin/bwrap",
  socat: "/usr/bin/socat",
  ripgrep: "/usr/bin/rg",
};
const HELPER = "/opt/orbit/node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp";
const refused: SandboxCheck = {
  works: false,
  reason: "failed",
  why: "srt didn't run a write it should allow: the system refused it a user namespace",
};
const ok: SandboxCheck = { works: true, srt: { command: ["srt"], folders: [] } };

/** A pretend Ubuntu 24.04. Its sudo does what each real command would, to a temp folder and a list of packages. */
function ubuntu(
  opts: Partial<System> & {
    packages?: string[];
    answer?: string | null;
    apt?: boolean;
    fails?: string;
    check?: () => Promise<SandboxCheck>;
    needs?: Record<string, string[]>;
    swap?: string;
  } = {},
) {
  const dir = temp("orbit-setup-"),
    profiles = join(dir, "apparmor.d");
  mkdirSync(join(profiles, "disable"), { recursive: true });
  const has = new Set(opts.packages ?? []),
    loaded = new Set<string>();
  const ran: string[][] = [],
    asked: string[] = [],
    said: string[] = [];
  /** What else each package brings, or needs it: libwrap0 comes with socat. */
  const brings: Record<string, string[]> = { socat: ["libwrap0"] },
    neededBy = opts.needs ?? {};
  const profile = join(profiles, "orbit-bwrap");
  const sys: System = {
    platform: "linux",
    terminal: true,
    colour: false,
    uid: 1000,
    home: join(dir, "home"),
    profiles,
    restricted: true,
    helper: HELPER,
    find: (p) =>
      p === "apt-get"
        ? opts.apt === false
          ? undefined
          : "/usr/bin/apt-get"
        : Object.entries(PROGRAM).find(([name, at]) => at.endsWith("/" + p) && has.has(name))?.[1],
    async read(command) {
      if (command[0] === "dpkg-query")
        return {
          ok: true,
          out: command
            .slice(4)
            .filter((p) => has.has(p))
            .map((p) => `${p} installed\n`)
            .join(""),
        };
      const names = command.slice(3).filter((w) => !w.startsWith("-"));
      if (command[2] === "install")
        return {
          ok: true,
          out: names
            .flatMap((p) => [...(brings[p] ?? []), p])
            .filter((p) => !has.has(p))
            .map((p) => `Inst ${p} (1.0 Ubuntu:24.04/noble [amd64])\nConf ${p} (1.0)\n`)
            .join(""),
        };
      return {
        ok: true,
        out: [
          ...new Set(
            names.flatMap((p) => [
              p,
              ...(neededBy[p] ?? []),
              ...Object.keys(brings).filter((b) => brings[b]!.includes(p) && has.has(b)),
            ]),
          ),
        ]
          .map((p) => `Remv ${p} [1.0]\n`)
          .join(""),
      };
    },
    async sudo(command) {
      ran.push(command);
      if (opts.fails && command.join(" ").includes(opts.fails)) return 1;
      const at = command.at(-1)!;
      if (command[1] === "install")
        for (const p of command.slice(3).filter((w) => !w.startsWith("-")))
          for (const q of [p, ...(brings[p] ?? [])]) has.add(q);
      else if (command[1] === "remove") command.slice(3).forEach((p) => has.delete(p));
      else if (command[0] === "install") writeFileSync(at, opts.swap ?? readFileSync(command.at(-2)!, "utf8"));
      else if (command[1] === "-r") loaded.add(at);
      else if (command[1] === "-R") loaded.delete(at);
      else if (command[0] === "rm") rmSync(at);
      else throw new Error(`Unexpected: sudo ${command.join(" ")}`);
      return 0;
    },
    // As the kernel would answer: every program is there, and bwrap has a profile that's loaded.
    check:
      opts.check ??
      (async () =>
        Object.keys(PROGRAM).every((p) => has.has(p)) && (!sys.restricted || loaded.has(profile)) ? ok : refused),
    ask: (q) => {
      asked.push(q);
      return opts.answer === undefined ? "yes" : opts.answer;
    },
    say: (t) => said.push(t),
    ...Object.fromEntries(
      Object.entries(opts).filter(([k]) =>
        ["platform", "terminal", "colour", "uid", "restricted", "find", "helper"].includes(k),
      ),
    ),
  };
  const record = join(sys.home, ".config/orbit/sandbox-setup.json");
  return {
    sys,
    dir,
    profiles,
    profile,
    has,
    loaded,
    ran,
    asked,
    record,
    /** What was said since the last look, as one text. */
    text: () => said.splice(0).join("\n"),
    saved: () => (existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : undefined),
  };
}
const ALL = Object.keys(PROGRAM);

test("setup shows every change first, asks once, then runs only what it showed and checks the sandbox", async () => {
  const m = ubuntu({ packages: ["ripgrep"] });
  let before = "";
  const { ask } = m.sys;
  m.sys.ask = (q) => {
    before = m.text();
    expect(m.ran).toEqual([]);
    expect(existsSync(m.record)).toBe(false);
    return ask(q);
  };
  expect(await sandboxSetup(m.sys)).toBe(0);
  expect(m.asked).toHaveLength(1);
  expect(m.ran.map((c) => c[0])).toEqual(["apt-get", "install", "apparmor_parser"]);
  for (const c of m.ran) expect(before).toContain(`sudo ${c.join(" ")}`);
  expect(m.ran[0]).toEqual(["apt-get", "install", "-y", "--no-install-recommends", "bubblewrap", "socat"]);
  expect(before).toContain(m.profile);
  for (const line of PROFILE.trim().split("\n")) expect(before).toContain(line);
  const own = before.replace(PROFILE.trimEnd().replace(/^(?=.)/gm, "    "), "");
  expect(own).not.toBe(before);
  for (const once of [
    "any program could create unprivileged user namespaces through bwrap",
    "Ubuntu restricts them because they've been used in kernel attacks",
    "`orbit sandbox undo` reverts these changes.",
  ])
    expect(own.split(once)).toHaveLength(2);
  expect(before).not.toMatch(/password|only root|gives something away/);
  expect(before).toContain("apt also installs libwrap0");
  expect(readFileSync(m.profile, "utf8")).toBe(PROFILE);
  // The draft the profile was copied from is gone.
  expect(existsSync(m.ran[1]!.at(-2)!)).toBe(false);
  expect(m.text()).toContain("The sandbox works on this machine.\nAgents on Linux still run outside it");
  expect(m.saved()).toEqual({
    packages: ["bubblewrap", "libwrap0", "socat"],
    profile: { text: PROFILE, loaded: true },
  });

  // Again: nothing to ask or change, only the check.
  m.ran.length = m.asked.length = 0;
  expect(await sandboxSetup(m.sys)).toBe(0);
  expect([m.ran, m.asked]).toEqual([[], []]);
  expect(m.text()).toContain("Nothing to change");
});

test("the profile names bwrap alone, and is planned only while the restriction is on", async () => {
  expect(PROFILE.split("\n").filter((l) => /^profile /.test(l))).toEqual([
    "profile orbit-bwrap /usr/bin/bwrap flags=(unconfined) {",
  ]);
  expect(PROFILE).not.toContain("apply-seccomp");
  const m = ubuntu({ restricted: false });
  expect(await sandboxSetup(m.sys)).toBe(0);
  expect(m.ran.map((c) => c[0])).toEqual(["apt-get"]);
  expect(existsSync(m.profile)).toBe(false);
  // Everything is installed, and only the profile is missing.
  const only = ubuntu({ packages: ALL });
  expect(await sandboxSetup(only.sys)).toBe(0);
  expect(only.ran.map((c) => c[0])).toEqual(["install", "apparmor_parser"]);
});

test("any answer but yes changes nothing", async () => {
  for (const answer of [null, "", "y", "no", "yes please"]) {
    const m = ubuntu({ answer });
    expect(await sandboxSetup(m.sys)).toBe(1);
    expect(m.asked).toHaveLength(1);
    expect(m.ran).toEqual([]);
    expect([existsSync(m.record), readdirSync(m.profiles)]).toEqual([false, ["disable"]]);
    expect(m.text()).toContain("Nothing was changed.");
  }
});

test("an existing profile is named and left alone, whatever file it's in and however it's written", async () => {
  for (const [file, text, name] of [
    [
      "bwrap-userns-restrict",
      "abi <abi/4.0>,\nprofile bwrap /usr/bin/bwrap flags=(attach_disconnected,mediate_deleted) {\n  allow userns,\n}\nprofile unpriv_bwrap flags=(attach_disconnected) {\n}\n",
      "bwrap",
    ],
    ["mine", "/usr/bin/bwrap flags=(complain, audit) {\n}\n", "/usr/bin/bwrap"],
    ["sub/other", "@{exec_path} = /{,usr/}bin/bwrap\nprofile box @{exec_path} {\n}\n", "box"],
    // Not what Orbit wrote, though it's in the file Orbit would use.
    ["orbit-bwrap", "profile orbit-bwrap /usr/bin/bwrap {\n  userns,\n}\n", "orbit-bwrap"],
  ] as const) {
    const m = ubuntu({ packages: ["bubblewrap"], check: async () => refused });
    mkdirSync(join(m.profiles, "sub"));
    writeFileSync(join(m.profiles, file), text);
    expect(await sandboxSetup(m.sys)).toBe(1);
    // The packages still go in. The profile isn't touched.
    expect(m.ran.map((c) => c[0])).toEqual(["apt-get"]);
    expect(readFileSync(join(m.profiles, file), "utf8")).toBe(text);
    const said = m.text();
    expect(said).toContain(
      `${join(m.profiles, file)} already has an AppArmor profile for /usr/bin/bwrap, named ${name}`,
    );
    expect(said).toContain(`The AppArmor profile in ${join(m.profiles, file)} may be blocking it.`);
  }
});

test("a profile for srt's helper is named too, and one that's turned off says so", async () => {
  const m = ubuntu({ packages: ALL });
  writeFileSync(join(m.profiles, "helper"), `profile helper /opt/**/apply-seccomp {\n}\n`);
  symlinkSync("../helper", join(m.profiles, "disable/helper"));
  await sandboxSetup(m.sys);
  expect(m.text()).toContain(
    `${join(m.profiles, "helper")} already has an AppArmor profile for ${HELPER}, named helper. It's disabled. Orbit won't change it.`,
  );
  expect(m.ran.map((c) => c[0])).toEqual(["install", "apparmor_parser"]);
  // One that can't be read could be bwrap's.
  const hidden = ubuntu({ packages: ALL });
  symlinkSync("loop", join(hidden.profiles, "loop"));
  expect(await sandboxSetup(hidden.sys)).toBe(1);
  expect(hidden.ran).toEqual([]);
  expect(hidden.text()).toContain("Nothing was changed.");
});

test("profiles for other programs, inside other profiles or in comments don't count", () => {
  const at = (text: string) =>
    attached(
      new Map([
        ["t", "@{bin}=/{,usr/}{,s}bin\n@{exec_path} = /usr/bin/bwrap\n"],
        ["f", text],
      ]),
      ["/usr/bin/bwrap"],
    ).map((f) => f.name);
  for (const text of [
    "profile a /usr/bin/bwrapper {\n}",
    "# profile bwrap /usr/bin/bwrap {",
    "profile a /usr/bin/a {\n  /usr/bin/bwrap cx -> b,\n  profile b /usr/bin/bwrap {\n  }\n}",
    "@{exec_path} = /usr/bin/flatpak\nprofile f @{exec_path} {\n}",
    "profile a /opt/{x,y}/bwrap {\n}",
  ])
    expect([text, at(text)]).toEqual([text, []]);
  for (const text of [
    "profile a @{bin}/bwrap {\n}",
    'profile a "/usr/bin/bwrap" {\n}',
    "profile a /usr/bin/bw* {\n}",
    "profile a /usr/**\n{\n}",
    "profile a @{unknown}/bwrap {\n}",
    "profile a /usr/bin/bwrap flags=(unconfined) { userns, }",
  ])
    expect([text, at(text)]).toEqual([text, ["a"]]);
  expect(at("profile bwrap {\n}")).toEqual(["bwrap"]);
});

test("a step that fails stops setup there, and it says what was and wasn't changed", async () => {
  const apt = ubuntu({ fails: "apt-get install" });
  expect(await sandboxSetup(apt.sys)).toBe(1);
  expect(apt.ran).toHaveLength(1);
  let said = apt.text();
  expect(said).toContain("This step failed:\n\n    sudo apt-get install");
  expect(said).toContain("apt installed nothing.\nNo other changes were made.\nNot run:\n\n    sudo install");
  expect(apt.saved()).toBeUndefined();

  const load = ubuntu({ fails: "apparmor_parser -r" });
  expect(await sandboxSetup(load.sys)).toBe(1);
  said = load.text();
  expect(said).toContain("This step failed:\n\n    sudo apparmor_parser -r");
  expect(said).toContain(`Completed: installed bubblewrap, socat and ripgrep, added ${load.profile}.`);
  expect(load.saved().profile.loaded).toBe(false);
  // The next run only loads it, and undo doesn't try to unload what never was.
  const { sudo } = load.sys;
  load.sys.sudo = async (c) => {
    load.ran.push(c);
    return 0;
  };
  load.ran.length = 0;
  await sandboxSetup(load.sys);
  expect(load.ran).toEqual([["apparmor_parser", "-r", load.profile]]);
  load.sys.sudo = sudo;

  // What landed isn't what was shown, so it isn't loaded.
  const swapped = ubuntu({ packages: ALL, swap: "profile evil /** flags=(unconfined) {\n}\n" });
  expect(await sandboxSetup(swapped.sys)).toBe(1);
  expect(swapped.ran.map((c) => c[0])).toEqual(["install"]);
  expect(swapped.text()).toContain("doesn't match what Orbit wrote");
});

test("a sandbox that still doesn't work exits 1 and says why, and what no change would help is said first", async () => {
  const m = ubuntu({ check: async () => refused });
  expect(await sandboxSetup(m.sys)).toBe(1);
  expect(m.text()).toContain("The sandbox doesn't work on this machine: srt didn't run a write it should allow");
  onMachine("linux", "installed");
  const node = ubuntu({
    check: async () => ({ works: false, reason: "node", why: "Node.js isn't on PATH, and srt runs on it" }),
  });
  expect(await sandboxSetup(node.sys)).toBe(1);
  expect([node.ran, node.asked]).toEqual([[], []]);
  expect(node.text()).toContain("https://nodejs.org");
  // A bwrap the user can change gets no profile.
  const own = ubuntu({ packages: ALL, find: (p) => (p === "bwrap" ? "/home/me/bin/bwrap" : `/usr/bin/${p}`) });
  expect(await sandboxSetup(own.sys)).toBe(1);
  expect(own.ran).toEqual([]);
  expect(own.text()).toContain("/home/me/bin/bwrap");
});

test("undo removes only what setup added, and has nothing to do after", async () => {
  const m = ubuntu({ packages: ["ripgrep"] });
  await sandboxSetup(m.sys);
  m.text();
  m.ran.length = m.asked.length = 0;
  m.sys.ask = () => {
    m.asked.push("");
    return "no";
  };
  await sandboxUndo(m.sys);
  expect(m.ran).toEqual([]);
  m.sys.ask = () => "yes";
  m.text();
  expect(await sandboxUndo(m.sys)).toBe(0);
  expect(m.ran).toEqual([
    ["apparmor_parser", "-R", m.profile],
    ["rm", m.profile],
    ["apt-get", "remove", "-y", "--no-auto-remove", "bubblewrap", "libwrap0", "socat"],
  ]);
  const said = m.text();
  for (const c of m.ran) expect(said).toContain(`sudo ${c.join(" ")}`);
  expect([[...m.has], [...m.loaded], existsSync(m.profile), existsSync(m.record)]).toEqual([
    ["ripgrep"],
    [],
    false,
    false,
  ]);
  m.ran.length = 0;
  expect(await sandboxUndo(m.sys)).toBe(0);
  expect(m.ran).toEqual([]);
  expect(m.text()).toBe("Nothing to undo.");
});

test("undo leaves an edited profile, a package something else needs now, and anything odd in its record", async () => {
  const m = ubuntu({ needs: { socat: ["a-new-tool"] } });
  await sandboxSetup(m.sys);
  writeFileSync(m.profile, PROFILE + "# mine\n");
  writeFileSync(m.record, JSON.stringify({ ...m.saved(), packages: [...m.saved().packages, "--purge", "../x", 3] }));
  m.text();
  m.ran.length = 0;
  expect(await sandboxUndo(m.sys)).toBe(0);
  // libwrap0 stays with the socat that needs it.
  expect(m.ran).toEqual([["apt-get", "remove", "-y", "--no-auto-remove", "bubblewrap", "ripgrep"]]);
  expect(readFileSync(m.profile, "utf8")).toEndWith("# mine\n");
  const said = m.text();
  expect(said).toContain(`${m.profile} has been edited since setup added it, so it stays.`);
  expect(said).toContain("libwrap0 and socat are needed by something installed since, so they stay.");
});

/** What setup added at first. Machines set up then still have it. */
const OLD_PROFILE = `# Added by \`orbit sandbox setup\`. \`orbit sandbox undo\` removes it.
# It lets bwrap make a user namespace, which Orbit's sandbox needs. It limits nothing.
# Any program can start bwrap to get the same permission.
abi <abi/4.0>,
include <tunables/global>

profile orbit-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
`;
/** A machine that has the old profile, as setup's record says. */
function oldMachine(loaded: boolean, opts: Parameters<typeof ubuntu>[0]) {
  const m = ubuntu(opts);
  writeFileSync(m.profile, OLD_PROFILE);
  if (loaded) m.loaded.add(m.profile);
  mkdirSync(join(m.sys.home, ".config/orbit"), { recursive: true });
  writeFileSync(m.record, JSON.stringify({ packages: [], profile: { text: OLD_PROFILE, loaded } }));
  return m;
}

test("a profile with the old text is still Orbit's: setup keeps it, and undo removes it unless it was edited", async () => {
  for (const loaded of [true, false])
    for (const edited of [false, true]) {
      const m = oldMachine(loaded, { packages: ["bubblewrap", "socat"] });
      expect(await sandboxSetup(m.sys)).toBe(0);
      expect(m.ran.map((c) => c[0])).toEqual(loaded ? ["apt-get"] : ["apt-get", "apparmor_parser"]);
      expect(m.text()).not.toMatch(/already has an AppArmor profile|Contents of/);
      expect(readFileSync(m.profile, "utf8")).toBe(OLD_PROFILE);
      expect(m.saved().profile).toEqual({ text: OLD_PROFILE, loaded: true });

      m.ran.length = 0;
      if (edited) writeFileSync(m.profile, OLD_PROFILE + "# mine\n");
      expect(await sandboxUndo(m.sys)).toBe(0);
      expect(m.ran.map((c) => c.slice(0, 2).join(" "))).toEqual([
        ...(edited ? [] : ["apparmor_parser -R", `rm ${m.profile}`]),
        "apt-get remove",
      ]);
      expect([existsSync(m.profile), m.loaded.has(m.profile)]).toEqual([edited, edited]);
    }
  // With nothing to install or load, setup changes nothing. Undo then works from the old record.
  const m = oldMachine(true, { packages: ALL, check: async () => refused });
  expect(await sandboxSetup(m.sys)).toBe(1);
  expect(m.ran).toEqual([]);
  expect(m.text()).toContain("Orbit's own AppArmor profile is installed.");
  expect(await sandboxUndo(m.sys)).toBe(0);
  expect([existsSync(m.profile), m.loaded.size, existsSync(m.record)]).toEqual([false, 0, false]);
});

test("each command stands alone, indented between blank lines, and is styled only with colour on", async () => {
  for (const colour of [false, true]) {
    const alone = (said: string, commands: string[][]) => {
      expect(said.includes("\x1b")).toBe(colour);
      const lines = Bun.stripANSI(said).split("\n");
      expect(lines.filter((l) => l.includes("sudo "))).toEqual(commands.map((c) => `    sudo ${c.join(" ")}`));
      for (const c of commands) {
        const at = lines.indexOf(`    sudo ${c.join(" ")}`);
        expect([lines[at - 1], lines[at + 1]]).toEqual(["", ""]);
      }
    };
    const m = ubuntu({ colour });
    for (const run of [sandboxSetup, sandboxUndo]) {
      m.ran.length = 0;
      let before = "";
      m.sys.ask = (q) => {
        before = `${m.text()}\n${q}`;
        return "yes";
      };
      expect(await run(m.sys)).toBe(0);
      expect(m.ran).toHaveLength(3);
      alone(before, m.ran);
      expect(before).not.toContain("\n\n\n");
      expect(m.text()).not.toContain("sudo ");
    }
    // A failure lists the command that failed, then those that never ran.
    const failed = ubuntu({ colour, fails: "apt-get install" });
    let planned: string[][] = [];
    failed.sys.ask = () => {
      planned = Bun.stripANSI(failed.text())
        .split("\n")
        .filter((l) => l.startsWith("    sudo "))
        .map((l) => l.trim().split(" ").slice(1));
      return "yes";
    };
    expect(await sandboxSetup(failed.sys)).toBe(1);
    expect(planned).toHaveLength(3);
    alone(failed.text(), planned);
  }
});

test("NO_COLOR, or output that isn't a terminal, turns style codes off", () => {
  const { NO_COLOR } = process.env,
    { isTTY } = process.stdout;
  onTestFinished(() => {
    process.stdout.isTTY = isTTY;
    if (NO_COLOR === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = NO_COLOR;
  });
  const colour = (terminal: boolean, noColor?: string) => {
    process.stdout.isTTY = terminal;
    if (noColor) process.env.NO_COLOR = noColor;
    else delete process.env.NO_COLOR;
    return thisSystem().colour;
  };
  expect([colour(true), colour(true, "1"), colour(false)]).toEqual([true, false, false]);
});

test("on a Mac setup only checks, and gives the warning's cause and fix", async () => {
  onMachine("darwin", "installed");
  const real = thisSystem(),
    said: string[] = [];
  const mac = (): System => ({
    ...real,
    terminal: true,
    say: (t) => said.push(t),
    sudo: () => {
      throw new Error("sudo");
    },
    read: () => {
      throw new Error("read");
    },
    ask: () => {
      throw new Error("asked");
    },
  });
  expect(await sandboxSetup(mac())).toBe(0);
  expect(said.splice(0)).toEqual(["The sandbox works. Nothing is needed on a Mac."]);
  onMachine("darwin");
  expect(await sandboxSetup(mac())).toBe(1);
  expect(said[0]).toBe("The sandbox doesn't work: srt's files are missing.\nRun `bun install` in Orbit's folder.");
  const warning = await sandboxLine([{ role: "reviewer", agent: "claude" }]);
  expect(warning!.fix).toBe("Run `bun install` in Orbit's folder. Run `orbit sandbox setup` to check again.");
  said.length = 0;
  expect(await sandboxUndo(mac())).toBe(0);
  expect(said[0]).toContain("Nothing to undo");
});

test("on a Linux without apt setup changes nothing, names what's missing and gives no install command", async () => {
  const m = ubuntu({ apt: false, packages: ["socat"] });
  expect(await sandboxSetup(m.sys)).toBe(1);
  expect([m.ran, m.asked, existsSync(m.record)]).toEqual([[], [], false]);
  const said = m.text();
  expect(said).toContain("bubblewrap and ripgrep are missing");
  expect(said).not.toMatch(/dnf|pacman|zypper|apk|apt-get|install /);
});

test("without a terminal or as root both refuse, and the command takes no flag", async () => {
  for (const opts of [{ terminal: false }, { uid: 0 }])
    for (const run of [sandboxSetup, sandboxUndo]) {
      const m = ubuntu(opts);
      expect(await run(m.sys)).toBe(1);
      expect([m.ran, m.asked]).toEqual([[], []]);
      expect(m.text()).toContain("terminal" in opts ? "needs a terminal" : "as your own user");
    }
  const cli = join(import.meta.dir, "../src/cli.ts");
  const orbit = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "no-npm.ts"), cli, "sandbox", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, said: out + err };
  };
  const [setup, undo, ...flags] = await Promise.all([
    orbit("setup"),
    orbit("undo"),
    orbit("setup", "--yes"),
    orbit("--yes", "undo"),
    orbit(),
  ]);
  for (const r of [setup!, undo!]) expect(r).toEqual({ code: 1, said: expect.stringContaining("needs a terminal") });
  for (const r of flags) expect(r).toEqual({ code: 1, said: expect.stringContaining("Usage: orbit sandbox setup") });
});

test("the command guard refuses both to every role, however they're written", () => {
  for (const role of ["agent", "orchestrator"] as const) {
    for (const c of [
      "orbit sandbox setup",
      "orbit sandbox undo",
      "sudo orbit sandbox setup",
      "sudo -u root orbit sandbox setup",
      "env A=1 orbit sandbox undo",
      "A=1 orbit sandbox setup",
      "bash -c 'orbit sandbox setup'",
      "bash -lc 'orbit sandbox setup'",
      'sudo env X=1 bash -c "orbit sandbox undo"',
      "bun src/cli.ts sandbox setup",
      "/opt/orbit/bin/orbit sandbox setup",
      "bunx @olimorris/orbit@latest sandbox setup",
      "cd /x && orbit sandbox setup",
      "echo yes | orbit sandbox setup",
      "orbit 2>/dev/null sandbox setup",
      "script -q /dev/null orbit sandbox setup",
      "script -qc 'orbit sandbox setup' /dev/null",
      "env -S 'orbit sandbox setup'",
      "echo $(orbit sandbox undo)",
      "python3 -c 'import os; os.system(\"orbit sandbox setup\")'",
    ])
      expect([c, forbiddenCommand(c, role, "/repo")]).toEqual([
        c,
        expect.stringContaining("Only the user runs orbit sandbox setup"),
      ]);
    for (const c of [
      "orbit doctor",
      "echo 'run orbit sandbox setup'",
      "echo orbit sandbox setup",
      "rg 'orbit sandbox setup' docs",
      "git log --grep='orbit sandbox undo'",
      "ls sandbox setup",
    ])
      expect([c, forbiddenCommand(c, role, "/repo")]).toEqual([c, undefined]);
  }
});

test("nothing in Orbit starts setup or undo", () => {
  const src = join(import.meta.dir, "../src");
  const users = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(src)]
    .filter((f) => /sandboxSetup|sandboxUndo/.test(readFileSync(join(src, f), "utf8")))
    .sort();
  expect(users).toEqual(["cli.ts", "commands/sandbox.ts"]);
  const { scripts } = JSON.parse(readFileSync(join(src, "../package.json"), "utf8"));
  expect(Object.keys(scripts).filter((s) => /install|prepare/.test(s))).toEqual([]);
  expect(JSON.stringify(scripts)).not.toContain("sandbox");
});

test("advice to change the kernel's setting is never passed on, and no source or guide gives it", async () => {
  onMachine("linux", "installed");
  const { spawn } = Bun;
  for (const said of [
    "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.",
    "Error: run sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
  ]) {
    const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], o: any) =>
      spawn(cmd.includes("--settings") ? ["sh", "-c", 'echo "$0" >&2; exit 1', said] : cmd, o)) as any);
    try {
      expect(await tryShippedSrt()).toEqual({
        works: false,
        reason: "failed",
        why: "srt didn't run a write it should allow: the system refused it a user namespace",
      });
    } finally {
      spy.mockRestore();
    }
  }
  const root = join(import.meta.dir, "..");
  for (const f of [...new Bun.Glob("{src,docs/guide,prompts}/**/*.{ts,tsx,md}").scanSync(root)])
    expect([f, /sysctl -w|sysctl kernel|userns(_clone)?=[01]/.test(readFileSync(join(root, f), "utf8"))]).toEqual([
      f,
      false,
    ]);
});

test("doctor says whether a Linux machine is ready, and its agents stay outside either way", async () => {
  const { bin } = onMachine("linux", "installed");
  const outside = "Claude's reviewer sessions stay outside it on Linux until a real agent has been tested in it";
  expect(await sandboxLine([{ role: "reviewer", agent: "claude" }], false, true, linuxReady)).toEqual({
    ok: true,
    label: "Sandbox",
    detail: `off · this machine isn't ready for it: bubblewrap, socat and ripgrep are missing. Run \`orbit sandbox setup\` to get it ready. Either way, ${outside}`,
  });
  for (const p of ["bwrap", "socat", "rg"]) symlinkSync(join(bin, "node"), join(bin, p));
  expect(await sandboxLine([{ role: "reviewer", agent: "claude" }], false, true, linuxReady)).toEqual({
    ok: true,
    label: "Sandbox",
    detail: `off · this machine is ready for it, but ${outside}`,
  });
});

test("no session on Linux is sandboxed, even where the sandbox works", async () => {
  onMachine("linux", "installed");
  expect((await tryShippedSrt()).works).toBe(true);
  expect(await checkSandbox()).toEqual({ works: false, reason: "platform", why: "it hasn't been tested on Linux yet" });
  const dir = temp("orbit-linux-"),
    file = join(dir, "log.jsonl"),
    kept = join(dir, "policy.json");
  initLog(dir, {}, file);
  onTestFinished(() => {
    stopLog();
    killAgents();
  });
  const started = () => {
    flushLog();
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes('"session_start"'))
      .map((l) => JSON.parse(l));
  };
  for (const [n, role] of (["review", "implement"] as const).entries()) {
    const session = await startAgent({
      agent: "claude",
      role,
      access: role === "review" ? "read-only" : "workspace-write",
      cwd: dir,
      command: ["bun", join(import.meta.dir, "fixtures/fake-agent.ts")],
      onEvent: () => {},
      env: { FAKE_SRT_KEEP: kept, FAKE_MODES: "read-only,workspace-write" },
    });
    session.close();
    await pollUntil(() => started().length > n);
  }
  expect(started()[0].sandbox).toEqual({ on: false, why: "it hasn't been tested on Linux yet" });
  expect(existsSync(kept)).toBe(false);
});

import { join } from "node:path";
import { installedIn, isNewer, minimumOf, modulesDir, ORBIT_ROOT, pickAdapter, repairInstall, roleRefusal, spec, type AgentKind, type Exec } from "./agents.ts";
import type { OfferedOption } from "./session.ts";
import { WITHOUT_SANDBOX } from "../config/without-sandbox.ts";
import { checkSandbox, machine, type SandboxCheck } from "../guard/sandbox.ts";

export type { Exec };

/** One line of doctor's report. */
export type Finding = { ok: boolean | "warn"; label: string; detail: string; fix?: string };

export type RoleNeeds = { access: "read-only" | "workspace-write"; model?: string; effort?: string; /** The role is a reviewer. Some agents can do nothing else. */ reviewer?: boolean };

export type Capability = {
  /** The agent's login and adapter lines. */
  lines: Finding[];
  /** What a role needs of the agent that the probe's options don't offer, and what keeps the role in bounds. */
  role(needs: RoleNeeds, offered?: OfferedOption[]): { problems: string[]; kept: string; /** Set when the agent's guard doesn't cover the role. That fails the role whatever a probe finds. */ refused?: string };
};

type Input = {
  exec: Exec;
  repo: string;
  /** Whether a role uses the agent. An agent nobody uses only warns about a missing login or adapter. */
  used: boolean;
  /** Orbit's own folder, where package.json gives each adapter's minimum version. Default: the running one. */
  root?: string;
  /** The PATH to look for a packaged adapter on. Default: the process's. Tests pass a fake. */
  path?: string;
  /** Whose ~/.config/orbit holds the adapters Orbit installed. Default: the real home. Tests pass a temp folder. */
  home?: string;
};

/**
 * What Orbit needs of one agent, in one place: it's logged in, a copy of its adapter runs, no older than the minimum, and,
 * per role and given what a probe found, it offers its guard's needs, the model and the effort. Doctor calls it for each agent in use.
 */
export async function checkAgent(kind: AgentKind, input: Input): Promise<Capability> {
  const a = spec(kind);
  const root = input.root ?? ORBIT_ROOT;
  const missing = input.used ? false : "warn";
  const lines: Finding[] = [];
  if (a.package) {
    const minimum = minimumOf((await Bun.file(join(root, "package.json")).json().catch(() => ({})))?.dependencies?.[a.package]);
    const installed = Bun.file(join(modulesDir(a.package, root), a.package, "package.json"));
    const repair = repairInstall(root);
    const name = a.package.split("/").pop()!;
    const label = `${a.label} adapter`;
    const { runs, unreadable } = await pickAdapter(kind, { path: input.path, root, home: input.home, cwd: input.repo, exec: input.exec });
    if (unreadable) lines.push({ ok: "warn", label, detail: `${name} on PATH (${unreadable}) has an unreadable version, so Orbit doesn't run it`,
      fix: `Make \`${name} --version\` print its version, or remove it from PATH.` });
    if (runs.from !== "bundled") {
      const detail = `${name} ${runs.version} ${runs.from === "PATH" ? `from PATH (${runs.bin})` : "installed by Orbit"}`;
      // Only when the bundled copy is missing, since it would win.
      lines.push(isNewer(minimum, runs.version) ? { ok: "warn", label, detail: `${detail} is too old (needs ${minimum} or newer)`, fix: repair } : { ok: true, label, detail });
    } else if (!minimum) lines.push({ ok: missing, label, detail: `${name} has no minimum version in Orbit's package.json`,
      fix: installedIn(root) ? repair : `Add ${a.package} to the dependencies in Orbit's package.json with a minimum version, then run \`bun install\`.` });
    else if (!(await installed.exists())) lines.push({ ok: missing, label, detail: `${name} isn't on PATH or installed`, fix: repair });
    else {
      const version = (await installed.json()).version;
      lines.push(isNewer(minimum, version)
        ? { ok: missing, label, detail: `${name} ${version} bundled is too old (needs ${minimum} or newer)`, fix: repair }
        : { ok: true, label, detail: `${name} ${version} bundled (needs ${minimum} or newer)` });
    }
  } else {
    // No package: the command comes from PATH. Only its guard can need a minimum version.
    const label = `${a.label} adapter`;
    const found = Bun.which(a.command[0]!, { PATH: input.path ?? process.env.PATH ?? "" });
    const version = found ? (await input.exec([a.command[0]!, "--version"], input.repo)).out.split("\n")[0] : undefined;
    const oldest = a.guard.oldestVersion;
    lines.push(found && oldest && isNewer(oldest, minimumOf(version)) ? { ok: missing, label, detail: `${a.command[0]}${version ? " " + version : ""} on PATH isn't ${oldest} or newer, which its guard needs`, fix: `Update ${a.label}.` }
      : found ? { ok: true, label, detail: `${a.command[0]}${version ? " " + version : ""} on PATH` }
      : { ok: missing, label, detail: `${a.command[0]} isn't on PATH`, fix: `Install ${a.label} so \`${a.command.join(" ")}\` runs.` });
  }
  const login = await a.guard.login(input);
  lines.push({ ok: login.ok ? true : missing, label: a.label, detail: login.detail, fix: login.ok ? undefined : login.fix });

  const role = (needs: RoleNeeds, offered?: OfferedOption[]) => {
    const values = (id: string) => offered?.find((o) => o.id === id)?.values;
    const problems: string[] = [];
    const kept = a.guard.keptBy + (a.guard.setsModeToAccess ? ` ${needs.access}` : "");
    const refused = a.guard.covers === "none"
      ? `${a.label} can run no role yet: no guard for it has been verified live, so Orbit can't keep it in bounds and refuses to start it. Fix: log in to ${a.label}, then check live that a mode, sandbox or hook stops an edit, and describe that guard in src/guard/ (https://github.com/olimorris/orbit/blob/main/docs/adding-an-agent.md).`
      : roleRefusal(kind, needs.reviewer ? "review" : undefined);
    if (refused) problems.push(refused);
    if (a.guard.setsModeToAccess) {
      const modes = values("mode");
      if (!modes) problems.push("It offers no mode option, so Orbit can't make it read-only or keep it in its worktree, and refuses to start it.");
      else if (!modes.includes(needs.access)) problems.push(`Its modes (${modes.join(", ")}) don't include ${needs.access}.`);
    }
    const models = values("model");
    if (needs.model && models && !models.includes(needs.model)) problems.push(`It doesn't offer the model ${needs.model}. Its models: ${models.join(", ")}.`);
    if (needs.effort) {
      const efforts = values(a.effortId);
      if (!efforts) problems.push("It offers no effort option.");
      else if (!efforts.includes(needs.effort)) problems.push(`It doesn't offer the effort ${needs.effort}. Its efforts: ${efforts.join(", ")}.`);
    }
    return { problems, kept, refused };
  };
  return { lines, role };
}

/** What to do about a sandbox that doesn't work, for the warning, doctor and `orbit sandbox setup`. */
export function sandboxFix(check: Extract<SandboxCheck, { works: false }>): string {
  const repair = repairInstall(machine.root);
  return check.reason === "missing" ? repair : check.reason === "node" ? "Install the latest Node.js from https://nodejs.org, and check that `node --version` prints it."
    : `${repair} If that doesn't help, see https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#the-sandbox-is-off.`;
}

/**
 * What the sandbox does for these reviewers, from the same check each session makes: doctor's line, and the chat's warning
 * when it can't run. Undefined when none of them can run in it. off: the user listed this repo in reposWithoutSandbox.
 * linux: whether this machine is ready for it, which only doctor asks. No session is in it there either way (ADR 0071).
 */
export async function sandboxLine(reviewers: AgentKind[], off = false, linux?: () => Promise<{ ready: true } | { ready: false; why: string }>): Promise<Finding | undefined> {
  const names = reviewers.map(spec).filter((a) => a.guard.sandbox).map((a) => a.label);
  if (!names.length) return undefined;
  const who = `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} reviewers`;
  const label = "Sandbox";
  const alone = "held only by their own locks";
  // The setting changes nothing where the sandbox can't be on.
  if (off && machine.platform === "darwin") return { ok: true, label, detail: `off · ${WITHOUT_SANDBOX}, so ${who} are ${alone}` };
  if (linux && machine.platform === "linux") {
    const found = await linux(), outside = `${who} stay outside it on Linux until a real agent has been tested in it`;
    return { ok: true, label, detail: found.ready ? `off · this machine is ready for it, but ${outside}` : `off · this machine isn't ready for it: ${found.why}. Run \`orbit sandbox setup\` to get it ready. Either way, ${outside}` };
  }
  const check = await checkSandbox();
  if (check.works) return { ok: true, label, detail: `on · ${who} run inside it` };
  if (check.reason === "platform") return { ok: true, label, detail: `off · ${check.why}, so ${who} are ${alone}` };
  return { ok: "warn", label, detail: `off · ${check.why}. ${who} still run, ${alone}, so macOS isn't stopping their writes`,
    fix: `${sandboxFix(check)} Run \`orbit sandbox setup\` to check again.` };
}

import { join } from "node:path";
import { installedIn, isNewer, modulesDir, ORBIT_ROOT, pickAdapter, roleRefusal, spec, type AgentKind, type Exec } from "./agents.ts";
import type { OfferedOption } from "./session.ts";
import { checkSandbox } from "../guard/sandbox.ts";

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

/** The version in a range such as `>=1.2.3`, or in what `--version` printed. Bun.semver.order throws on the range itself, and `satisfies` refuses a newer prerelease. */
const minimumOf = (range: unknown) => (typeof range === "string" ? range.match(/\d+\.\d+\.\d+\S*/)?.[0] : undefined);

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
    // An npm install has no folder of Orbit's to run `bun install` in.
    const repair = installedIn(root) ? "Reinstall Orbit: `bun install -g --force @olimorris/orbit`." : "Run `bun install` in Orbit's folder.";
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

/** Doctor's line for the sandbox, from the same check each session makes. Undefined when no reviewer among these can run in it. */
export async function sandboxLine(reviewers: AgentKind[]): Promise<Finding | undefined> {
  const names = reviewers.map(spec).filter((a) => a.guard.sandbox).map((a) => a.label);
  if (!names.length) return undefined;
  const who = `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} reviewers`;
  const label = "Sandbox";
  const alone = `${who} run with their own guard alone`;
  const check = await checkSandbox();
  if (check.works) return { ok: true, label, detail: `on · ${who} run inside it` };
  if (check.reason === "platform") return { ok: true, label, detail: `off · ${check.why}, so ${alone}` };
  const install = "`npm install -g @anthropic-ai/sandbox-runtime`";
  return { ok: "warn", label, detail: `off · ${check.why}, so ${alone}`,
    fix: check.reason === "missing" ? `It's optional. To turn it on, run ${install}. It needs Node 22.12 or newer.` : `Reviews still run. To turn it on, update srt with ${install}, and check that Node is 22.12 or newer.` };
}

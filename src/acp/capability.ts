import { join } from "node:path";
import {
  effortOption,
  installedIn,
  isNewer,
  minimumOf,
  modulesDir,
  ORBIT_ROOT,
  pickAdapter,
  repairInstall,
  roleRefusal,
  spec,
  type AgentKind,
  type Exec,
} from "../agents/registry.ts";
import type { OfferedOption, Probed } from "./session.ts";
import { allowedSitesNow, offBy, SANDBOX_ALLOWS } from "../config/sandbox-settings.ts";
import { reachesGitHub } from "../sandbox/github.ts";
import { checkSandbox, machine, onLinux, sandboxFix, type SandboxCheck } from "../sandbox/sandbox.ts";

export { sandboxFix };
export type { Exec };

/** One line of doctor's report. */
export type Finding = { ok: boolean | "warn"; label: string; detail: string; fix?: string };

export type RoleNeeds = {
  access: "read-only" | "workspace-write";
  model?: string;
  effort?: string /** The role is a reviewer. Some agents can do nothing else. */;
  reviewer?: boolean;
};

export type Capability = {
  /** The agent's login and adapter lines. */
  lines: Finding[];
  /** What a role needs of the agent that the probe's options don't offer, and what keeps the role in bounds. */
  role(
    needs: RoleNeeds,
    offered?: OfferedOption[],
  ): {
    problems: string[];
    kept: string /** Set when the agent's guard doesn't cover the role. That fails the role whatever a probe finds. */;
    refused?: string;
  };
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
    const minimum = minimumOf(
      (
        await Bun.file(join(root, "package.json"))
          .json()
          .catch(() => ({}))
      )?.dependencies?.[a.package],
    );
    const installed = Bun.file(join(modulesDir(a.package, root), a.package, "package.json"));
    const repair = repairInstall(root);
    const name = a.package.split("/").pop()!;
    const label = `${a.label} adapter`;
    const { runs, unreadable } = await pickAdapter(kind, {
      path: input.path,
      root,
      home: input.home,
      cwd: input.repo,
      exec: input.exec,
    });
    if (unreadable)
      lines.push({
        ok: "warn",
        label,
        detail: `${name} on PATH (${unreadable}) has an unreadable version, so Orbit doesn't run it`,
        fix: `Make \`${name} --version\` print its version, or remove it from PATH.`,
      });
    if (runs.from !== "bundled") {
      const detail = `${name} ${runs.version} ${runs.from === "PATH" ? `from PATH (${runs.bin})` : "installed by Orbit"}`;
      // Only when the bundled copy is missing, since it would win.
      lines.push(
        isNewer(minimum, runs.version)
          ? { ok: "warn", label, detail: `${detail} is too old (needs ${minimum} or newer)`, fix: repair }
          : { ok: true, label, detail },
      );
    } else if (!minimum)
      lines.push({
        ok: missing,
        label,
        detail: `${name} has no minimum version in Orbit's package.json`,
        fix: installedIn(root)
          ? repair
          : `Add ${a.package} to the dependencies in Orbit's package.json with a minimum version, then run \`bun install\`.`,
      });
    else if (!(await installed.exists()))
      lines.push({ ok: missing, label, detail: `${name} isn't on PATH or installed`, fix: repair });
    else {
      const version = (await installed.json()).version;
      lines.push(
        isNewer(minimum, version)
          ? {
              ok: missing,
              label,
              detail: `${name} ${version} bundled is too old (needs ${minimum} or newer)`,
              fix: repair,
            }
          : { ok: true, label, detail: `${name} ${version} bundled (needs ${minimum} or newer)` },
      );
    }
  } else {
    // No package: the command comes from PATH. Only its guard can need a minimum version.
    const label = `${a.label} adapter`;
    const found = Bun.which(a.command[0]!, { PATH: input.path ?? process.env.PATH ?? "" });
    // One that only the sandbox holds never runs outside it, not even for its version.
    const version =
      found && !a.guard.onlySandbox
        ? (await input.exec([a.command[0]!, "--version"], input.repo)).out.split("\n")[0]
        : undefined;
    const oldest = a.guard.oldestVersion;
    lines.push(
      found && oldest && isNewer(oldest, minimumOf(version))
        ? {
            ok: missing,
            label,
            detail: `${a.command[0]}${version ? " " + version : ""} on PATH isn't ${oldest} or newer, which its guard needs`,
            fix: `Update ${a.label}.`,
          }
        : found
          ? { ok: true, label, detail: `${a.command[0]}${version ? " " + version : ""} on PATH` }
          : {
              ok: missing,
              label,
              detail: `${a.command[0]} isn't on PATH`,
              fix: a.guard.onlySandbox
                ? `Install it, or change \`command\` in ${a.guard.sandbox?.widenIn}.`
                : `Install ${a.label} so \`${a.command.join(" ")}\` runs.`,
            },
    );
  }
  const login = await a.guard.login?.(input);
  if (login)
    lines.push({
      ok: login.ok ? true : missing,
      label: a.label,
      detail: login.detail,
      fix: login.ok ? undefined : login.fix,
    });

  const role = (needs: RoleNeeds, offered?: OfferedOption[]) => {
    const values = (id: string) => offered?.find((o) => o.id === id)?.values;
    const problems: string[] = [];
    const kept = a.guard.keptBy + (a.guard.setsModeToAccess ? ` ${needs.access}` : "");
    const refused =
      a.guard.covers === "none"
        ? `${a.label} can run no role yet: no guard for it has been verified live, so Orbit can't keep it in bounds and refuses to start it. Fix: log in to ${a.label}, then check live that a mode, sandbox or hook stops an edit, and describe that guard in src/agents/ (https://github.com/olimorris/orbit/blob/main/docs/adding-an-agent.md).`
        : roleRefusal(kind, needs.reviewer ? "review" : undefined);
    if (refused) problems.push(refused);
    if (a.guard.setsModeToAccess) {
      const modes = values("mode");
      if (!modes)
        problems.push(
          "It offers no mode option, so Orbit can't make it read-only or keep it in its worktree, and refuses to start it.",
        );
      else if (!modes.includes(needs.access))
        problems.push(`Its modes (${modes.join(", ")}) don't include ${needs.access}.`);
    }
    const models = values("model");
    if (needs.model && models && !models.includes(needs.model))
      problems.push(`It doesn't offer the model ${needs.model}. Its models: ${models.join(", ")}.`);
    if (needs.effort) {
      const efforts = effortOption(a, offered)?.values;
      if (!efforts) problems.push("It offers no effort option.");
      else if (!efforts.includes(needs.effort))
        problems.push(`It doesn't offer the effort ${needs.effort}. Its efforts: ${efforts.join(", ")}.`);
    }
    return { problems, kept, refused };
  };
  return { lines, role };
}

/**
 * Doctor's line for an agent that only the sandbox holds: it starts inside one and opens an ACP session, or why not. probed is
 * what starting it gave, when it was started. An agent nobody uses only warns.
 */
export function heldLine(
  kind: AgentKind,
  used: boolean,
  sandbox: SandboxCheck,
  probed?: Probed | OfferedOption[] | (Error & { refused?: string }),
): Finding {
  const { label, guard } = spec(kind);
  const bad = used ? false : "warn";
  if (!sandbox.works)
    return {
      ok: bad,
      label,
      detail: `it won't start, because only the sandbox holds it · ${sandbox.why}`,
      fix: sandboxFix(sandbox) ?? "Use another agent on this machine.",
    };
  if (!probed) return { ok: true, label, detail: "the sandbox works · not started" };
  if (probed instanceof Error) {
    const [first = "", ...rest] = probed.message.split("\n");
    // The agent's own last words often say more than the ACP error does.
    const last = rest
      .filter((l) => l.trim())
      .at(-1)
      ?.trim()
      .slice(0, 300);
    return {
      ok: bad,
      label,
      detail: "it doesn't start in the sandbox and open an ACP session",
      fix: probed.refused
        ? first.includes(probed.refused)
          ? first
          : `${first} ${probed.refused}`
        : `${first}${last ? ` Its last output: ${last}` : ""} Run its command by hand to see more, or check \`command\` in ${guard.sandbox?.widenIn}.`,
    };
  }
  const refused = Array.isArray(probed) ? undefined : probed.refused;
  const detail = "starts in the sandbox and opens an ACP session";
  // It may do without what was refused, so this only warns.
  return refused
    ? { ok: "warn", label, detail: `${detail} · the sandbox refused it something`, fix: refused }
    : { ok: true, label, detail };
}

/** A role that only reads, whose session runs in the sandbox, and the agent that has it. */
export type SandboxedRole = { role: "orchestrator" | "spec" | "report" | "helper" | "reviewer"; agent: AgentKind };
const CALLED = {
  orchestrator: "orchestrator",
  spec: "spec",
  report: "research and design",
  helper: "helper",
  reviewer: "reviewer",
} as const;
/** Names in a sentence: "a", "a and b", "a, b and c". */
const listed = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");

/**
 * What the sandbox does here, from the same check each session makes: doctor's line, and the chat's warning when it can't
 * run. roles and build.workers: who has which role. An agent that can't run in it isn't named, and one that only the sandbox
 * holds has heldLine instead, and is here only when GitHub has to be shut to it. Undefined when that leaves nothing to say. build is left out where only roles that read matter.
 * With it, the checks count too, whichever agent builds. off: the user listed this repo in reposWithoutSandbox, and build.off,
 * in reposWithoutWorkerSandbox. anySite: the roles that look things up may reach any site. linux: what the machine
 * is missing, asked only when the sandbox doesn't work there. sockets: those the user opened for the orchestrator, because
 * Linux opens none (ADR 0084).
 */
export async function sandboxLine(
  roles: SandboxedRole[],
  off = false,
  anySite = true,
  linux?: () => Promise<{ ready: true } | { ready: false; why: string }>,
  build?: { workers: AgentKind[]; off: boolean },
  sockets: string[] = [],
): Promise<Finding | undefined> {
  const canRun = (kind: AgentKind) => {
    const { guard } = spec(kind);
    return !!guard.sandbox && !guard.onlySandbox;
  };
  const reads = roles.filter((r) => canRun(r.agent)),
    work = (build?.workers ?? []).filter(canRun).map((kind) => spec(kind).label);
  const onlyHeld = off
    ? []
    : roles.filter((r) => {
        const { guard } = spec(r.agent);
        return guard.onlySandbox && reachesGitHub(guard.sandbox!.sites);
      });
  const sessions = (some: SandboxedRole[]) =>
    `${listed([...new Set(some.map((r) => r.agent))].map((kind) => `${spec(kind).label}'s ${listed((Object.keys(CALLED) as SandboxedRole["role"][]).filter((role) => some.some((r) => r.agent === kind && r.role === role)).map((role) => CALLED[role]))}`))} sessions`;
  type Group = { who: string[]; off?: string; alone: string };
  const readers: Group | undefined = reads.length
    ? {
        who: [sessions(reads)],
        ...(off ? { off: offBy("reposWithoutSandbox") } : {}),
        alone: "are held only by their own locks",
      }
    : undefined;
  const builders: Group | undefined = build && {
    who: [...(work.length ? [`${listed(work)} workers`] : []), "checks"],
    ...(build.off ? { off: offBy("reposWithoutWorkerSandbox") } : {}),
    alone: work.length ? "run outside it, the workers held only by their own locks" : "run outside it",
  };
  const groups = [readers, builders].filter((g) => g !== undefined);
  if (!groups.length && !onlyHeld.length) return undefined;
  const label = "Sandbox";
  const who = (g: Group[]) => listed(g.flatMap((x) => x.who));
  const start = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const out = groups.filter((g) => g.off),
    inside = groups.filter((g) => !g.off);
  const byChoice = out.map((g) => `${g.off}, so ${who([g])} ${g.alone}`).join(". ");
  const none: Finding | undefined = groups.length ? { ok: true, label, detail: `off · ${byChoice}` } : undefined;
  if (!inside.length && !onlyHeld.length) return none;
  const looksUp = !off && reads.some((r) => r.role !== "reviewer"),
    onList = looksUp && !anySite ? allowedSitesNow() : [];
  const reaching = [...(off ? [] : reads), ...onlyHeld];
  const sites =
    looksUp && anySite
      ? "any"
      : [...reaching.flatMap((r) => spec(r.agent).guard.sandbox!.sites), ...(onList === "any" ? [] : onList)];
  const check = await checkSandbox(process.env, undefined, sites);
  const also = byChoice ? `. ${start(byChoice)}` : "";
  const noSockets =
    onLinux() && sockets.length && !off && reads.some((r) => r.role === "orchestrator")
      ? `. \`${SANDBOX_ALLOWS}.unixSockets\` opens nothing on Linux`
      : "";
  // Only these roles miss the other sites or GitHub. A build never reaches them.
  if (check.works && check.githubClosed)
    return {
      ok: "warn",
      label,
      detail: `on · ${sessions(reaching)} run inside it, but none can open ${sites === "any" ? "other sites or GitHub" : "GitHub"}: ${check.githubClosed}${builders && !builders.off ? `. ${start(who([builders]))} run inside it as usual` : ""}${also}${noSockets}`,
      fix: `${repairInstall(machine.root)} Run \`orbit doctor --all\` to check again.`,
    };
  if (!inside.length) return none;
  if (check.works) {
    const detail = `on · ${who(inside)} run inside it${also}`;
    return noSockets
      ? {
          ok: "warn",
          label,
          detail: `${detail}${noSockets}`,
          fix: `The orchestrator's tools can't reach ${listed(sockets)} here. Take ${sockets.length > 1 ? "them" : "it"} out of that setting if you only use Linux.`,
        }
      : { ok: true, label, detail };
  }
  if (check.reason === "platform")
    return {
      ok: true,
      label,
      detail: `off · ${check.why}, so ${inside.map((g) => `${who([g])} ${g.alone}`).join(", and ")}${also}`,
    };
  const names = inside.flatMap((g) => g.who),
    agents = names.some((n) => n !== "checks");
  const held = agents ? `, ${names.includes("checks") ? "the agents " : ""}held only by their own locks` : "";
  if (onLinux()) {
    const found = check.reason === "failed" ? await linux?.() : undefined,
      fix = sandboxFix(check)!;
    return {
      ok: "warn",
      label,
      detail: `off · ${found && !found.ready ? found.why : check.why}. ${start(who(inside))} still run${held}${also}`,
      fix: check.reason === "failed" ? fix : `${fix} Then run \`orbit sandbox setup\`.`,
    };
  }
  return {
    ok: "warn",
    label,
    detail: `off · ${check.why}. ${start(who(inside))} still run${held}, so macOS isn't stopping their writes${also}`,
    fix: `${sandboxFix(check)} Run \`orbit sandbox setup\` to check again.`,
  };
}

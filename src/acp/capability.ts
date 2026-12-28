import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { installedIn, isNewer, modulesDir, ORBIT_ROOT, pickAdapter, roleRefusal, spec, type AgentKind, type AgentSpec, type Exec } from "./agents.ts";
import type { OfferedOption } from "./session.ts";

export type { Exec };

/** One line of doctor's report. */
export type Finding = { ok: boolean | "warn"; label: string; detail: string; fix?: string };

export type RoleNeeds = { access: "read-only" | "workspace-write"; model?: string; effort?: string; /** The role is a reviewer. Some agents can do nothing else. */ reviewer?: boolean };

export type Capability = {
  /** The agent's login and adapter lines. */
  lines: Finding[];
  /** What a role needs of the agent that the probe's options don't offer, and what keeps the role in bounds. */
  role(needs: RoleNeeds, offered?: OfferedOption[]): { problems: string[]; kept: string; /** Set when the agent's guard rules the role out, or it has none. That fails the role whatever a probe finds. */ refused?: string };
};

type Input = {
  exec: Exec;
  repo: string;
  /** Whether a role uses the agent. An agent nobody uses only warns about a missing login or adapter. */
  used: boolean;
  /** Orbit's own folder, where package.json pins the adapters. Default: the running one. */
  root?: string;
  /** The PATH to look for a packaged adapter on. Default: the process's. Tests pass a fake. */
  path?: string;
  /** Whose ~/.config/orbit holds the adapters Orbit installed. Default: the real home. Tests pass a temp folder. */
  home?: string;
};

type Login = { ok: boolean; detail: string; fix: string };

const logins: Record<AgentSpec["login"], (i: Input) => Promise<Login>> = {
  async claude({ exec, repo }) {
    let auth: { loggedIn?: boolean; authMethod?: string } = {};
    try { auth = JSON.parse((await exec(["claude", "auth", "status"], repo)).out); } catch {}
    return { ok: !!auth.loggedIn, detail: auth.loggedIn ? `logged in with ${auth.authMethod ?? "an unknown method"}` : "not logged in",
      fix: "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`." };
  },
  async codex() {
    const ok = !!(process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) || (await Bun.file(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")).exists());
    return { ok, detail: ok ? "login found" : "no login found", fix: "Run `codex login` or set CODEX_API_KEY. Orbit never signs in for you." };
  },
  async gemini() {
    const ok = !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI) || existsSync(join(homedir(), ".gemini/oauth_creds.json"));
    return { ok, detail: ok ? "login found" : "no login found", fix: "Run `gemini` and log in, or set GEMINI_API_KEY. Orbit never signs in for you." };
  },
  // Listing the models needs a login and sends no prompt.
  async antigravity({ exec, repo }) {
    const ok = await exec(["agy", "models"], repo).then((r) => r.ok, () => false);
    return { ok, detail: ok ? "logged in" : "not logged in, or `agy models` can't reach Google", fix: "Run `agy` and log in, then check that `agy models` lists the models. Orbit never signs in for you." };
  },
  // It exits 0 with no login, so the count is what says so. Its free models need none, but a review shouldn't rest on them.
  async opencode({ exec, repo }) {
    const out = await exec(["opencode", "auth", "list"], repo).then((r) => (r.ok ? r.out : ""), () => "");
    const ok = [...out.matchAll(/(\d+) (?:credential|environment variable)s?\b/g)].some((m) => Number(m[1]) > 0);
    return { ok, detail: ok ? "login found" : "no login found", fix: "Run `opencode auth login`. Orbit never signs in for you." };
  },
  // No command says whether it's logged in without a prompt. Opening a session does, so a role on it fails its probe instead.
  async copilot() {
    return { ok: true, detail: "login checked when its session opens. Run `copilot login` if that fails", fix: "" };
  },
};

/**
 * What Orbit needs of one agent, in one place: it's logged in, a copy of its adapter runs, no older than the pin, and,
 * per role and given what a probe found, it offers its guard's needs, the model and the effort. Doctor calls it for each agent in use.
 */
export async function checkAgent(kind: AgentKind, input: Input): Promise<Capability> {
  const a = spec(kind);
  const root = input.root ?? ORBIT_ROOT;
  const missing = input.used ? false : "warn";
  const lines: Finding[] = [];
  if (a.package) {
    const pin: string | undefined = (await Bun.file(join(root, "package.json")).json().catch(() => ({})))?.dependencies?.[a.package];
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
      lines.push(isNewer(pin, runs.version) ? { ok: "warn", label, detail: `${detail} is older than Orbit's pin ${pin}`, fix: repair } : { ok: true, label, detail });
    } else if (!pin) lines.push({ ok: missing, label, detail: `${name} isn't pinned in Orbit's package.json`, fix: `Run \`bun add --exact ${a.package}\` in Orbit's folder.` });
    else if (!(await installed.exists())) lines.push({ ok: missing, label, detail: `${name} isn't on PATH or installed`, fix: repair });
    else {
      const version = (await installed.json()).version;
      lines.push(version === pin
        ? { ok: true, label, detail: `${name} ${version} bundled (pinned ${pin})` }
        : { ok: missing, label, detail: `${name} ${version} is installed, but Orbit pins ${pin}`, fix: repair });
    }
  } else {
    // No package: the command comes from PATH, and has no pin to check against.
    const label = `${a.label} adapter`;
    const found = Bun.which(a.command[0]!, { PATH: input.path ?? process.env.PATH ?? "" });
    const version = found ? (await input.exec([a.command[0]!, "--version"], input.repo)).out.split("\n")[0] : undefined;
    lines.push(found ? { ok: true, label, detail: `${a.command[0]}${version ? " " + version : ""} on PATH (no pin)` }
      : { ok: missing, label, detail: `${a.command[0]} isn't on PATH`, fix: `Install ${a.label} so \`${a.command.join(" ")}\` runs.` });
  }
  const login = await logins[a.login](input);
  lines.push({ ok: login.ok ? true : missing, label: a.label, detail: login.detail, fix: login.ok ? undefined : login.fix });

  const role = (needs: RoleNeeds, offered?: OfferedOption[]) => {
    const values = (id: string) => offered?.find((o) => o.id === id)?.values;
    const problems: string[] = [];
    let kept: string, refused: string | undefined;
    if (a.guard === "hook") kept = "Orbit's hook";
    else if (a.guard === "sandbox") {
      kept = `sandbox mode ${needs.access}`;
      const modes = values("mode");
      if (!modes) problems.push("It offers no mode option, so Orbit can't make it read-only or keep it in its worktree, and refuses to start it.");
      else if (!modes.includes(needs.access)) problems.push(`Its modes (${modes.join(", ")}) don't include ${needs.access}.`);
    } else if (a.guard === "read-only-hook") {
      kept = "Orbit's hook, which each session proves is running before it reviews";
      refused = roleRefusal(kind, needs.reviewer ? "review" : undefined);
      if (refused) problems.push(refused);
    } else if (a.guard === "locked-agent" || a.guard === "tool-list") {
      kept = a.guard === "tool-list" ? "a list of read-only tools" : "a read-only agent Orbit defines";
      refused = roleRefusal(kind, needs.reviewer ? "review" : undefined);
      if (refused) problems.push(refused);
    } else {
      kept = "nothing";
      refused = `${a.label} can run no role yet: no guard for it has been verified live, so Orbit can't keep it in bounds and refuses to start it. Fix: log in to ${a.label}, then check live that a mode, sandbox or hook stops an edit, and set its guard in src/acp/agents.ts (https://github.com/olimorris/orbit/blob/main/docs/adding-an-agent.md).`;
      problems.push(refused);
    }
    const models = values("model");
    if (needs.model && models && !models.includes(needs.model)) problems.push(`It doesn't offer the model ${needs.model}. Its models: ${models.join(", ")}.`);
    if (needs.effort && !a.effortByModel) {
      const efforts = values(a.effortId);
      if (!efforts) problems.push("It offers no effort option.");
      else if (!efforts.includes(needs.effort)) problems.push(`It doesn't offer the effort ${needs.effort}. Its efforts: ${efforts.join(", ")}.`);
    }
    return { problems, kept, refused };
  };
  return { lines, role };
}

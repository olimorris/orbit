import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spec, type AgentKind, type AgentSpec } from "./agents.ts";
import type { OfferedOption } from "./session.ts";

/** Runs a command and returns whether it passed and what it printed. Tests pass a fake. */
export type Exec = (cmd: string[], cwd: string) => Promise<{ ok: boolean; out: string }>;

/** One line of doctor's report. */
export type Finding = { ok: boolean | "warn"; label: string; detail: string; fix?: string };

export type RoleNeeds = { access: "read-only" | "workspace-write"; model?: string; effort?: string };

export type Capability = {
  /** The agent's login and adapter lines. */
  lines: Finding[];
  /** What a role needs of the agent that the probe's options don't offer, and what keeps the role in bounds. */
  role(needs: RoleNeeds, offered?: OfferedOption[]): { problems: string[]; kept: string; /** Set when the agent has no guard at all. That fails the role whatever a probe finds. */ unguarded?: string };
};

type Input = {
  exec: Exec;
  repo: string;
  /** Whether a role uses the agent. An agent nobody uses only warns about a missing login or adapter. */
  used: boolean;
  /** Ratchet's own folder, where package.json pins the adapters and node_modules holds them. */
  root?: string;
};

const ROOT = new URL("../../", import.meta.url).pathname;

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
    return { ok, detail: ok ? "login found" : "no login found", fix: "Run `codex login` or set CODEX_API_KEY. Ratchet never signs in for you." };
  },
  async gemini() {
    const ok = !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI) || existsSync(join(homedir(), ".gemini/oauth_creds.json"));
    return { ok, detail: ok ? "login found" : "no login found", fix: "Run `gemini` and log in, or set GEMINI_API_KEY. Ratchet never signs in for you." };
  },
};

/**
 * What Ratchet needs of one agent, in one place: it's logged in, its adapter is installed at the pinned version, and,
 * per role and given what a probe found, it offers its guard's needs, the model and the effort. Doctor calls it for each agent in use.
 */
export async function checkAgent(kind: AgentKind, input: Input): Promise<Capability> {
  const a = spec(kind);
  const root = input.root ?? ROOT;
  const missing = input.used ? false : "warn";
  const lines: Finding[] = [];
  if (a.package) {
    const pin: string | undefined = (await Bun.file(join(root, "package.json")).json().catch(() => ({})))?.dependencies?.[a.package];
    const installed = Bun.file(join(root, "node_modules", a.package, "package.json"));
    const name = a.package.split("/").pop()!;
    const label = `${a.label} adapter`;
    if (!pin) lines.push({ ok: missing, label, detail: `${name} isn't pinned in Ratchet's package.json`, fix: `Run \`bun add --exact ${a.package}\` in Ratchet's folder.` });
    else if (!(await installed.exists())) lines.push({ ok: missing, label, detail: `${name} isn't installed`, fix: "Run `bun install` in Ratchet's folder." });
    else {
      const version = (await installed.json()).version;
      lines.push(version === pin
        ? { ok: true, label, detail: `${name} ${version} (pinned ${pin})` }
        : { ok: missing, label, detail: `${name} ${version} is installed, but Ratchet pins ${pin}`, fix: "Run `bun install` in Ratchet's folder." });
    }
  } else {
    // No package: the command comes from PATH, and has no pin to check against.
    const label = `${a.label} adapter`;
    const found = Bun.which(a.command[0]!);
    const version = found ? (await input.exec([a.command[0]!, "--version"], input.repo)).out.split("\n")[0] : undefined;
    lines.push(found ? { ok: true, label, detail: `${a.command[0]}${version ? " " + version : ""} on PATH (no pin)` }
      : { ok: missing, label, detail: `${a.command[0]} isn't on PATH`, fix: `Install ${a.label} so \`${a.command.join(" ")}\` runs.` });
  }
  const login = await logins[a.login](input);
  lines.push({ ok: login.ok ? true : missing, label: a.label, detail: login.detail, fix: login.ok ? undefined : login.fix });

  const role = (needs: RoleNeeds, offered?: OfferedOption[]) => {
    const values = (id: string) => offered?.find((o) => o.id === id)?.values;
    const problems: string[] = [];
    let kept: string, unguarded: string | undefined;
    if (a.guard === "hook") kept = "Ratchet's hook";
    else if (a.guard === "sandbox") {
      kept = `sandbox mode ${needs.access}`;
      const modes = values("mode");
      if (!modes) problems.push("It offers no mode option, so Ratchet can't make it read-only or keep it in its worktree, and refuses to start it.");
      else if (!modes.includes(needs.access)) problems.push(`Its modes (${modes.join(", ")}) don't include ${needs.access}.`);
    } else {
      kept = "nothing";
      unguarded = `${a.label} can run no role yet: no guard for it has been verified live, so Ratchet can't keep it in bounds and refuses to start it. Fix: log in to ${a.label}, then check live that a mode, sandbox or hook stops an edit, and set its guard in src/acp/agents.ts (docs/guide/adding-an-agent.md).`;
      problems.push(unguarded);
    }
    const models = values("model");
    if (needs.model && models && !models.includes(needs.model)) problems.push(`It doesn't offer the model ${needs.model}. Its models: ${models.join(", ")}.`);
    if (needs.effort) {
      const efforts = values(a.effortId);
      if (!efforts) problems.push("It offers no effort option.");
      else if (!efforts.includes(needs.effort)) problems.push(`It doesn't offer the effort ${needs.effort}. Its efforts: ${efforts.join(", ")}.`);
    }
    return { problems, kept, unguarded };
  };
  return { lines, role };
}

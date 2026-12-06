import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decidePermission } from "../src/acp/session.ts";
import { doctor } from "../src/commands/doctor.ts";
import { loadWorkflow } from "../src/config/workflow.ts";

const options = [
  { kind: "allow_once", optionId: "yes" },
  { kind: "allow_always", optionId: "always" },
  { kind: "reject_once", optionId: "no" },
];
const pick = (kind: string, readOnly: boolean, opts = options) => decidePermission({ subject: { type: "tool_call", toolCall: { kind } }, options: opts }, readOnly).outcome;

test("a read-only session is denied every edit and command, and allowed reads", () => {
  for (const kind of ["edit", "delete", "move", "execute", "other"]) expect(pick(kind, true)).toEqual({ outcome: "selected", optionId: "no" });
  for (const kind of ["read", "search", "fetch", "think"]) expect(pick(kind, true)).toEqual({ outcome: "selected", optionId: "yes" });
});

test("a read-only session may call Ratchet's own tools, named exactly, even as an execute call", () => {
  const ask = (title: string, kind = "execute") => decidePermission({ title: "Run MCP tool?", subject: { type: "tool_call", toolCall: { kind, title } as never }, options }, true).outcome;
  // Codex sends the generic title above and marks the call execute. The call's own title names the tool.
  expect(ask("ratchet: submit_design")).toEqual({ outcome: "selected", optionId: "yes" });
  expect(ask("mcp__ratchet__submit_verdict", "other")).toEqual({ outcome: "selected", optionId: "yes" });
  // A command that only mentions a tool, or another server's tool, is still denied.
  expect(ask("echo ratchet: submit_design")).toEqual({ outcome: "selected", optionId: "no" });
  expect(ask("github: create_issue")).toEqual({ outcome: "selected", optionId: "no" });
  expect(decidePermission({ subject: { type: "command", command: "ratchet: submit_design" }, options }, true).outcome).toEqual({ outcome: "selected", optionId: "no" });
});

test("a read-only session with no reject option cancels the request", () => {
  expect(pick("edit", true, [{ kind: "allow_once", optionId: "yes" }])).toEqual({ outcome: "cancelled" });
});

test("a session that isn't read-only allows as before", () => {
  expect(pick("edit", false)).toEqual({ outcome: "selected", optionId: "yes" });
});

test("workflow.yaml reviewers can be Codex", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-"));
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "stages:\n  review:\n    reviewers:\n      - agent: codex\n        model: gpt-5\n      - model: opus\n");
  expect((await loadWorkflow(dir)).reviewers).toEqual([{ agent: "codex", model: "gpt-5" }, { agent: "claude", model: "opus" }]);
});

test("doctor reports the Codex adapter, and accepts Codex in any role", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-"));
  await $`git init -q`.cwd(dir);
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "stages:\n  review:\n    reviewers:\n      - agent: codex\n        model: gpt-5\n");
  let checks = await doctor(dir);
  expect(checks.find((c) => c.label === "Codex" || c.label === "Codex adapter")?.detail).toContain("codex-acp");
  expect(checks.find((c) => c.label === "Workflow")?.ok).toBe(true);
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "stages:\n  build:\n    implement:\n      agent: codex\n");
  checks = await doctor(dir);
  expect(checks.find((c) => c.label === "Workflow")?.ok).toBe(true);
  await Bun.write(join(dir, ".ratchet/workflow.yaml"), "stages:\n  build:\n    implement:\n      agent: gemini\n");
  expect((await doctor(dir)).find((c) => c.label === "Workflow")?.ok).toBe(false);
});

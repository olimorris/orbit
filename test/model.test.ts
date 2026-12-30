import { expect, test } from "bun:test";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";

test("a warning on a done task leaves only when dismissed, and the task stays done", () => {
  const m = createModel();
  m.upsertTask({ id: "T1", title: "Add a", stage: "merge", status: "done", owned: [] });
  m.message({
    id: "T1-warning-a",
    taskId: "T1",
    stage: "merge",
    from: "Orbit",
    title: "T1 Add a - your edits are in a git stash",
    summary: "`a.ts`",
    actions: ["dismiss"],
  });
  expect(m.taskGroups().waiting.map((t) => t.id)).toEqual(["T1"]);
  m.handled("T1", "the orchestrator sent it back");
  recordReply(m, "T1", "thanks");
  expect(recordDecision(m, "T1-warning-a", "reject")).toBeUndefined();
  expect(m.waiting()).toHaveLength(1);
  recordDecision(m, "T1-warning-a", "approve");
  expect(m.waiting()).toEqual([]);
  expect(m.state.tasks[0]!.status).toBe("done");
  expect(m.state.items.at(-1)).toMatchObject({ kind: "record", text: "You dismissed T1's warning" });
});

test("images are numbered across the session, and the count is saved with the chat", () => {
  const m = createModel();
  expect([m.nextImage(), m.nextImage(), m.nextImage()]).toEqual([1, 2, 3]);
  expect(m.chat().images).toBe(3);
});

test("a loaded chat carries the count on, an old chat starts at 0, and an unloaded one resets", () => {
  const m = createModel();
  m.loadChat({ items: [{ kind: "notice", text: "hi" } as never], turn: 1, images: 9 });
  expect(m.nextImage()).toBe(10);
  m.unloadChat(1);
  expect(m.nextImage()).toBe(1);
  const old = createModel();
  old.loadChat({ items: [], turn: 0 });
  expect(old.nextImage()).toBe(1);
});

test("a restored draft's image number is reached, so the next image is numbered after it", () => {
  const m = createModel();
  m.reachImage(7);
  expect(m.nextImage()).toBe(8);
});

test("a fresh conversation and an unloaded chat reset the count, but not below a restored draft's images", () => {
  const m = createModel();
  m.nextImage();
  m.nextImage();
  m.resetImages();
  expect(m.nextImage()).toBe(1);
  const d = createModel();
  d.reachImage(7);
  d.loadChat({ items: [], turn: 0, images: 3 });
  d.unloadChat(0);
  expect(d.nextImage()).toBe(8);
  d.resetImages();
  expect(d.nextImage()).toBe(8);
});

test("chunks in one text block join with nothing added", () => {
  const m = createModel();
  m.setBusy(true);
  m.stream("Hel");
  m.stream("lo");
  expect(m.state.items.map((x) => x.kind === "orchestrator" && x.text)).toEqual(["Hello"]);
});

test("a reply from a new turn starts a new paragraph, even with nothing between", () => {
  const m = createModel();
  m.setBusy(true);
  m.stream("useAgentsOwnMcpServers: false");
  m.setBusy(false);
  m.setBusy(true);
  m.stream("Night. ");
  m.stream("Next.");
  const x = m.state.items.at(-1)!;
  expect(m.state.items).toHaveLength(1);
  expect(x.kind === "orchestrator" && x.text).toBe("useAgentsOwnMcpServers: false\n\nNight. Next.");
});

test("text after a tool call starts a new paragraph in the chat and in a thread", () => {
  const m = createModel();
  m.setBusy(true);
  m.stream("Before.");
  m.tool("t1", "ls");
  m.stream("After.");
  expect(m.state.items.map((x) => x.kind)).toEqual(["orchestrator", "tool", "orchestrator"]);
  m.threadStream("T1", "Before.");
  m.threadBreak("T1");
  m.threadStream("T1", "After");
  m.threadStream("T1", ".");
  const e = m.state.threads["T1"]!.at(-1)!;
  expect(e.kind === "say" && e.text).toBe("Before.\n\nAfter.");
});

test("a task shown without its PR's checks loses the ones on screen", () => {
  const m = createModel();
  const task = { id: "T1", title: "Add a", stage: "merge" as const, status: "working" as const, owned: [] };
  m.upsertTask({ ...task, prChecks: { passed: 1, failed: 0, total: 2 } });
  expect(m.state.tasks[0]!.prChecks).toEqual({ passed: 1, failed: 0, total: 2 });
  m.upsertTask({ ...task });
  expect(m.state.tasks[0]!.prChecks).toBeUndefined();
});

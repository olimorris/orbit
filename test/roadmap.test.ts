import { expect, test } from "bun:test";
import { syncRoadmap, type FinishedTask } from "../src/roadmap.ts";

const done = (id: string, extra: Partial<FinishedTask> = {}): FinishedTask => ({ id, title: "Title", status: "done", ...extra });

test("a done task's item moves to Done with its PR", () => {
  const md = "# R\n\n## Plan\n\n- **T99 - Title.** Do it.\n- **T5 - Other.** x\n\n## Done\n\n- **T1 - Old.** PR #1.\n";
  const out = syncRoadmap(md, [done("T99", { pr: "https://github.com/o/r/pull/12" })]);
  expect(out).toBe("# R\n\n## Plan\n\n- **T5 - Other.** x\n\n## Done\n\n- **T1 - Old.** PR #1.\n- **T99 - Title.** PR #12.\n");
});

test("plain items match, and a done task with no PR names its branch", () => {
  const out = syncRoadmap("## Plan\n\n- T99 - Title\n", [done("T99", { branch: "ratchet/t99-x" })]);
  expect(out).toBe("## Plan\n\n## Done\n\n- **T99 - Title.** On branch ratchet/t99-x.\n");
});

test("a dropped task gets its note, and its PR when it had one", () => {
  const t: FinishedTask = { id: "T2", title: "Two", status: "dropped", note: "The orchestrator dropped it: replaced by T100" };
  expect(syncRoadmap("- **T2 - Two.** x\n", [t])).toContain("- **T2 - Two.** Dropped: The orchestrator dropped it: replaced by T100.\n");
  expect(syncRoadmap("- **T2 - Two.** x\n", [{ ...t, pr: "https://github.com/o/r/pull/3" }])).toContain("Dropped: The orchestrator dropped it: replaced by T100. PR #3.\n");
});

test("an existing Done item is replaced in place, not duplicated", () => {
  const md = "## Done\n\n- **T99 - Title.** Old text.\n  more\n- **T100 - Next.** PR #2.\n";
  const out = syncRoadmap(md, [done("T99", { pr: "https://github.com/o/r/pull/9" })]);
  expect(out).toBe("## Done\n\n- **T99 - Title.** PR #9.\n- **T100 - Next.** PR #2.\n");
});

test("a missing Done section is created at the end", () => {
  const out = syncRoadmap("# R\n\n- **T99 - Title.** x\n- Keep\n", [done("T99", { pr: "x/pull/1" })]);
  expect(out).toBe("# R\n\n- Keep\n\n## Done\n\n- **T99 - Title.** PR #1.\n");
});

test("range and longer IDs are left alone", () => {
  const md = "## Plan\n\n- T64 to T71 - batch\n- **T990 - Big.** x\n- **T64 - Real.** y\n";
  const out = syncRoadmap(md, [done("T99", { pr: "p/1" }), done("T64", { pr: "p/2" })]);
  expect(out).toContain("- T64 to T71 - batch\n- **T990 - Big.** x\n");
  expect(out).not.toContain("T64 - Real.** y");
  expect(out).toContain("- **T64 - Title.** PR #2.");
});

test("indented continuation lines leave with their item", () => {
  const md = "## Plan\n\n- **T99 - Title.** x\n  - sub\n\n  para\n- Keep\n";
  expect(syncRoadmap(md, [done("T99", { pr: "p/1" })])).toBe("## Plan\n\n- Keep\n\n## Done\n\n- **T99 - Title.** PR #1.\n");
});

test("a second run changes nothing", () => {
  const tasks = [done("T99", { pr: "p/1" }), { id: "T2", title: "Two", status: "dropped" as const, note: "n" }];
  const once = syncRoadmap("## Plan\n\n- **T99 - Title.** x\n- T2 - Two\n", tasks);
  expect(syncRoadmap(once, tasks)).toBe(once);
});

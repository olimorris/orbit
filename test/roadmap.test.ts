import { expect, test } from "bun:test";
import {
  addTaskLine,
  changeRoadmapItems,
  replaceTaskItem,
  syncRoadmap,
  taskLine,
  type FinishedTask,
} from "../src/roadmap.ts";

const done = (id: string, extra: Partial<FinishedTask> = {}): FinishedTask => ({
  id,
  title: "Title",
  status: "done",
  ...extra,
});

test("a done task's item moves to Done with its PR", () => {
  const md = "# R\n\n## Plan\n\n- **T99 - Title.** Do it.\n- **T5 - Other.** x\n\n## Done\n\n- **T1 - Old.** PR #1.\n";
  const out = syncRoadmap(md, [done("T99", { pr: "https://github.com/o/r/pull/12" })]);
  expect(out).toBe(
    "# R\n\n## Plan\n\n- **T5 - Other.** x\n\n## Done\n\n- **T1 - Old.** PR #1.\n- **T99 - Title.** PR #12.\n",
  );
});

test("plain items match, and a done task with no PR names its branch", () => {
  const out = syncRoadmap("## Plan\n\n- T99 - Title\n", [done("T99", { branch: "orbit/t99-x" })]);
  expect(out).toBe("## Plan\n\n## Done\n\n- **T99 - Title.** On branch orbit/t99-x.\n");
});

test("a dropped task gets its note, and its PR when it had one", () => {
  const t: FinishedTask = {
    id: "T2",
    title: "Two",
    status: "dropped",
    note: "The orchestrator dropped it: replaced by T100",
  };
  expect(syncRoadmap("- **T2 - Two.** x\n", [t])).toContain(
    "- **T2 - Two.** Dropped: The orchestrator dropped it: replaced by T100.\n",
  );
  expect(syncRoadmap("- **T2 - Two.** x\n", [{ ...t, pr: "https://github.com/o/r/pull/3" }])).toContain(
    "Dropped: The orchestrator dropped it: replaced by T100. PR #3.\n",
  );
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
  expect(syncRoadmap(md, [done("T99", { pr: "p/1" })])).toBe(
    "## Plan\n\n- Keep\n\n## Done\n\n- **T99 - Title.** PR #1.\n",
  );
});

test("a second run changes nothing", () => {
  const tasks = [done("T99", { pr: "p/1" }), { id: "T2", title: "Two", status: "dropped" as const, note: "n" }];
  const once = syncRoadmap("## Plan\n\n- **T99 - Title.** x\n- T2 - Two\n", tasks);
  expect(syncRoadmap(once, tasks)).toBe(once);
});

const line = "- **T3 - New.** Does it.";

test("a task line ends its title and summary with one full stop each", () => {
  expect(taskLine("T3", "New..", "Does\nit")).toBe(line);
  expect(taskLine("T3", "New")).toBe("- **T3 - New.**");
});

test("a line goes after a section's last item and its continuation lines", () => {
  const md = "# R\n\n## Chat input\n\n- a\n- b\n  more\n\nProse.\n\n## Other\n\n- c\n";
  expect(addTaskLine(md, line, "chat input")).toEqual({
    markdown: md.replace("  more\n", `  more\n${line}\n`),
    section: "Chat input",
  });
});

test("a section with no items gets the line under it", () => {
  expect(addTaskLine("## A\n## Done\n", line, "A").markdown).toBe(`## A\n\n${line}\n\n## Done\n`);
  expect(addTaskLine("## A\n\nProse.\n", line, "A").markdown).toBe(`## A\n\nProse.\n\n${line}\n`);
});

test("a missing section is made before Done, or at the end", () => {
  const md = "# R\n\n## Plan\n\n- a\n\n## Done\n\n- d\n";
  expect(addTaskLine(md, line)).toEqual({
    markdown: md.replace("## Done", `## Tasks\n\n${line}\n\n## Done`),
    section: "Tasks",
  });
  expect(addTaskLine("# R\n\n- a\n", line, "New bits").markdown).toBe(`# R\n\n- a\n\n## New bits\n\n${line}\n`);
});

test("no file starts a roadmap, and Done is never the section", () => {
  expect(addTaskLine(undefined, line).markdown).toBe(`# Roadmap\n\n## Tasks\n\n${line}\n`);
  expect(addTaskLine("## Done\n\n- d\n", line, "done").markdown).toBe(`## Tasks\n\n${line}\n\n## Done\n\n- d\n`);
});

test("a copy takes the old item's place and keeps its text", () => {
  const md = "## A\n\n- **T1 - Old.** Text after T1 - x.\n  more\n- b\n";
  const copy = { id: "T3", title: "Old" };
  expect(replaceTaskItem(md, "T1", copy)).toEqual({ markdown: md.replace("**T1 - ", "**T3 - "), section: "A" });
  expect(replaceTaskItem(md, "T1", { ...copy, summary: "Fresh" })!.markdown).toBe(
    "## A\n\n- **T3 - Old.** Fresh.\n- b\n",
  );
  expect(replaceTaskItem("- T1 - Old\n", "T1", { ...copy, summary: "Fresh" })!.markdown).toBe(
    "- **T3 - Old.** Fresh.\n",
  );
});

test("an item only in Done isn't in the plan", () => {
  expect(replaceTaskItem("## Done\n\n- **T1 - Old.** PR #1.\n", "T1", { id: "T3", title: "Old" })).toBeUndefined();
});

test("a copy goes back where the old item was after it moved to Done", () => {
  const dropped: FinishedTask = { id: "T1", title: "Old", status: "dropped", note: "n" };
  const copy = { id: "T3", title: "Old" };
  const item = "- **T1 - Old.** Text.\n  more";
  const plans = [
    `## A\n\n- a\n${item}\n- b\n`,
    `## A\n\n${item}\n- b\n\n## B\n\n- c\n`,
    `## A\n\n- a\n\n${item}\n\n- b\n`,
    `## A\n\n${item}\n\n## Done\n\n- d\n`,
    `## A\n\n- same\n\n## B\n\n- same\n${item}\n`,
  ];
  for (const before of plans) {
    const out = replaceTaskItem(syncRoadmap(before, [dropped]), "T1", copy, before)!;
    expect(syncRoadmap(out.markdown, [dropped])).toBe(syncRoadmap(before.replace("**T1 - ", "**T3 - "), [dropped]));
  }
});

test("a copy goes back beside lines added meanwhile", () => {
  const before = "## A\n\n- **T1 - Old.** Text.\n";
  const now = "## A\n\n- new\n\n## Done\n\n- **T1 - Old.** Dropped.\n";
  expect(replaceTaskItem(now, "T1", { id: "T3", title: "Old" }, before)!.markdown).toBe(
    now.replace("- new", "- **T3 - Old.** Text.\n- new"),
  );
});

test("a retitled copy gets its new title and keeps the old item's text", () => {
  const md = "## A\n\n- **T1 - Old.** Text.\n  more\n";
  const copy = { id: "T3", title: "New", retitled: true };
  expect(replaceTaskItem(md, "T1", copy)!.markdown).toBe("## A\n\n- **T3 - New.** Text.\n  more\n");
  expect(replaceTaskItem(md, "T1", { ...copy, summary: "Fresh" })!.markdown).toBe("## A\n\n- **T3 - New.** Fresh.\n");
  expect(replaceTaskItem("- T1 - Old\n", "T1", copy)!.markdown).toBe("- **T3 - New.**\n");
});

const plan =
  "# R\n\nGoal.\n\n## Plan\n\n- **T1 - One.** Do it.\n  - nested one\n\n  After a blank.\n- two\n\n## Backlog\n\n- three\n- four\n\n## Done\n\n- **T9 - Nine.** PR #9.\n";
const changed = (changes: unknown[], markdown: string | undefined = plan) =>
  changeRoadmapItems(markdown, changes, ["T1"]).markdown;

test("changes add, change and remove items in different sections, and leave every other line", () => {
  const out = changeRoadmapItems(
    plan,
    [
      { action: "add", section: "## backlog", item: "- five\n  - nested five\n" },
      { action: "change", section: "PLAN", find: "two", item: "- 2 costs $& more" },
      { action: "remove", section: "Backlog", find: "three" },
    ],
    ["T1"],
  );
  expect(out.markdown).toBe(
    plan.replace("- two", () => "- 2 costs $& more").replace("- three\n- four\n", "- four\n- five\n  - nested five\n"),
  );
  expect(out.summaries).toEqual([
    'Added "five" to "Backlog".',
    'Changed "two" in "Plan".',
    'Removed "three" from "Backlog".',
  ]);
});

test("changing or removing an item covers its nested bullets and what follows a blank line", () => {
  const whole = "- **T1 - One.** Do it.\n  - nested one\n\n  After a blank.\n";
  const item = "- **T1 - One.** New.";
  for (const find of ["nested one", "After a blank"])
    expect(changed([{ action: "change", section: "Plan", find, item }])).toBe(plan.replace(whole, `${item}\n`));
  const { markdown } = changeRoadmapItems(plan, [{ action: "remove", section: "Plan", find: "nested one" }], []);
  expect(markdown).toBe(plan.replace(whole, ""));
});

test("removing a section's only item leaves one blank line", () => {
  const remove = [{ action: "remove", section: "A", find: "a" }];
  expect(changed(remove, "## A\n\n- a\n\n## B\n")).toBe("## A\n\n## B\n");
  expect(changed(remove, "## A\n\n- a\n")).toBe("## A\n");
});

test("each change applies to the result of the one before, and add makes a missing section or file", () => {
  const changes = [
    { action: "add", section: "New", item: "- a" },
    { action: "change", section: "New", find: "a", item: "- b" },
  ];
  expect(changed(changes)).toBe(plan.replace("## Done", "## New\n\n- b\n\n## Done"));
  expect(changeRoadmapItems(undefined, changes, []).markdown).toBe("# Roadmap\n\n## New\n\n- b\n");
});

test("a refused change says which one and why", () => {
  const good = { action: "add", section: "Plan", item: "- ok" };
  const refusals: [unknown, string][] = [
    [{ action: "remove", section: "Backlog", find: "two" }, 'in no item in "Backlog"'],
    [{ action: "remove", section: "Plan", find: "Goal" }, 'in no item in "Plan"'],
    [{ action: "remove", section: "Backlog", find: "r" }, 'in 2 items in "Backlog"'],
    [{ action: "remove", section: "Nope", find: "x" }, 'no "## Nope" section'],
    [{ action: "change", section: "Nope", find: "x", item: "- y" }, 'no "## Nope" section'],
    [{ action: "move", section: "Plan" }, "action must be"],
    [null, "action must be"],
    [{ action: "add", item: "- x" }, "needs section"],
    [{ action: "add", section: "##", item: "- x" }, "section has no name"],
    [{ action: "add", section: "Plan" }, "needs item"],
    [{ action: "change", section: "Plan", find: "two", item: " " }, "needs item"],
    [{ action: "change", section: "Plan", item: "- x" }, "needs find"],
    [{ action: "remove", section: "Plan", find: "" }, "needs find"],
    [{ action: "remove", section: "Plan", find: 2 }, "needs find"],
    ...["x", "  - x", "- x\n- y", "- x\ny", "- x\n\n## Y", "-"].map((item): [unknown, string] => [
      { action: "add", section: "Plan", item },
      "exactly one list item",
    ]),
  ];
  for (const [bad, why] of refusals) {
    expect(() => changed([good, bad])).toThrow("Change 2 of 2 was refused: ");
    expect(() => changed([good, bad])).toThrow(why);
  }
});

test("Done can't be changed, however its heading is written", () => {
  for (const section of ["Done", "done", "## Done", "##DONE", "  ##  done  "])
    for (const change of [
      { action: "add", item: "- x" },
      { action: "change", find: "Nine", item: "- x" },
      { action: "remove", find: "Nine" },
    ])
      expect(() => changed([{ ...change, section }])).toThrow('Orbit keeps "## Done" itself');
});

test("an open task's item can change but keeps its ID, and can't be removed", () => {
  const change = { action: "change", section: "Plan", find: "One" };
  expect(() => changed([{ action: "remove", section: "Plan", find: "One" }])).toThrow("T1 is still open");
  for (const item of ["- One", "- **T10 - One.**", "- **T2 - One.**"])
    expect(() => changed([{ ...change, item }])).toThrow("T1 is still open");
  expect(changed([{ ...change, item: "- T1 - Uno" }])).toContain("\n- T1 - Uno\n- two\n");
});

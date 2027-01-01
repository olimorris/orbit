// The PR's description: the template, the review, the screenshots, and keeping your edits.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Forge } from "../src/merge/forge.ts";
import { type Joined } from "../src/merge/stage.ts";
import { initLog, stopLog } from "../src/log.ts";
import { takePrDescription } from "../src/tasks/results/pr-template.ts";
import { setUpMergeStage, PR, type Setup, setup, handedShots } from "./fixtures/merge-stage.ts";

setUpMergeStage();

test("the PR opens with a Screenshots section linking the shots on orbit/shots, and no image reaches the task branch or main", async () => {
  const h = await setup();
  await handedShots(h);
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run(await h.load());
  const sha = (await $`git ls-remote origin refs/heads/orbit/shots`.cwd(h.repo).text()).split("\t")[0];
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  expect(h.calls.bodies[0]).toContain(
    `## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/${sha}/T1/a.png?raw=true)`,
  );
  expect((await $`git ls-tree -r --name-only ${sha}`.cwd(h.repo).text()).trim()).toBe("T1/a.png");
  expect((await $`git ls-tree -r --name-only orbit/t1`.cwd(h.repo).text()).trim()).toBe("README.md\na.txt");
  expect((await $`git ls-tree -r --name-only main`.cwd(h.repo).text()).trim()).toBe("README.md");
});

const TEMPLATE = "## What\n<!-- say what -->\n\n## Screenshots\n\n# Checks\n- [ ] Tested\n";
const FILLED_IN = "## What\nAdds a.\n\n## Screenshots\nSee below.\n\n# Checks\n- [x] Tested";

/** Opens T1's PR, with a template in the worktree and what the worker handed in. Returns its body and why a template went unused. */
async function openedBody(o: { template?: string; at?: string; filled?: string; shots?: boolean; after?: boolean }) {
  const h = await setup();
  if (o.template !== undefined) await Bun.write(join(h.repo, o.at ?? ".github/pull_request_template.md"), o.template);
  await h.store.write("T1", "spec.md", "THE SPEC");
  if (o.shots) await handedShots(h);
  if (o.after) await h.store.save({ ...h.task, id: "T9", status: "done", pr: "https://example.test/pr/9" });
  await takePrDescription(h.store, h.task, { prDescription: o.filled });
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined, ...(o.after ? { after: ["T9"] } : {}) });
  initLog(h.repo, {});
  try {
    await h.stage.run(await h.load());
  } finally {
    stopLog();
  }
  const logged = (await Bun.file(join(h.repo, ".orbit/state/log.jsonl")).text())
    .split("\n")
    .filter((l) => l.includes("pr_template_unused"));
  expect(h.calls.opened).toBe(1);
  return { body: h.calls.bodies[0]!, logged };
}
const shotSections = (body: string) => body.split("\n").filter((l) => l.startsWith("## Screenshots")).length;

test("with a template, the PR opens with the filled one, then what it builds on and the review in its first section, and no spec", async () => {
  for (const at of ["PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.txt", ".github/Pull_Request_Template.md"]) {
    const { body, logged } = await openedBody({ template: "## What\n", at, filled: "## What\nAdds a.", after: true });
    expect(body).toMatch(/^## What\nAdds a\.\n\nBuilds on T9 \(https:[^)]+\/pr\/9\)\.\n\n### Review\n\n- [^\n]+ok$/);
    expect(logged).toEqual([]);
  }
});

test("the shots go in the template's own Screenshots section, or last when it has none", async () => {
  const own = (await openedBody({ template: TEMPLATE, filled: FILLED_IN, shots: true })).body;
  expect(own).toMatch(
    /^## What\nAdds a\.\n\n### Review\n\n- [^\n]+ok\n\n## Screenshots\n\n!\[thread folded[^\n]+\n\n# Checks\n- \[x\] Tested$/,
  );
  expect(shotSections(own)).toBe(1);
  const last = (await openedBody({ template: "## What\n", filled: "## What\nAdds a.", shots: true })).body;
  expect(last).toMatch(/^## What\nAdds a\.\n\n### Review\n\n[^\n]+\n\n## Screenshots\n\n!\[thread folded[^\n]+$/);
});

test("a template's commented-out Screenshots section stays whole, so the review and the shots show", async () => {
  const hidden = "<!--\n## Screenshots\nAdd if UI changed\n-->";
  const { body } = await openedBody({
    template: `## What\n\n${hidden}\n`,
    filled: `## What\nAdds a.\n\n${hidden}`,
    shots: true,
  });
  expect(body).toStartWith(`## What\nAdds a.\n\n${hidden}\n\n### Review\n\n`);
  expect(body).toMatch(/ok\n\n## Screenshots\n\n!\[thread folded[^\n]+$/);
});

test("the review goes at the end of the Summary section, under its subsections and before the next heading", async () => {
  const filled = "## Why\nx\n\n## Summary\nAdds a.\n\n### Detail\ny\n\n## Checklist\n- [x] Tested";
  const { body } = await openedBody({ template: "## Summary\n", filled, after: true });
  expect(body).toMatch(
    /^## Why\nx\n\n## Summary\nAdds a\.\n\n### Detail\ny\n\nBuilds on T9 [^\n]+\n\n### Review\n\n- [^\n]+ok\n\n## Checklist\n- \[x\] Tested$/,
  );
});

test("a review in the template's Screenshots section survives the shots, when the PR opens and when it updates", async () => {
  for (const after of [true, false]) {
    const { body } = await openedBody({
      template: "## Screenshots\n",
      filled: "## Screenshots\nNone.",
      shots: true,
      after,
    });
    const builds = after ? "Builds on T9 [^\\n]+\\n\\n" : "";
    const whole = new RegExp(
      `^## Screenshots\\n\\n!\\[thread folded[^\\n]+\\n\\n${builds}### Review\\n\\n- [^\\n]+ok$`,
    );
    expect(body).toMatch(whole);
    const h = await setup({ prBody: body });
    await handedShots(h);
    await h.stage.run(h.task);
    expect(h.calls.described[0]).toMatch(whole);
  }
});

test("with no template, or a filled one that isn't usable, the PR opens with the spec, and an unusable one is logged", async () => {
  const today = await openedBody({ shots: true });
  expect(today.body).toMatch(/^THE SPEC\n\n## Review\n\n[^\n]+\n\n## Screenshots\n\n!\[/);
  // Each repo's shots have their own commit.
  const same = (body: string) => expect(body.replace(/blob\/\w+/, "")).toBe(today.body.replace(/blob\/\w+/, ""));
  const none = await openedBody({ filled: FILLED_IN, shots: true });
  same(none.body);
  expect([...today.logged, ...none.logged]).toEqual([]);
  for (const [filled, why] of [
    [undefined, "didn't hand in"],
    ["  \n", "is empty"],
    ["## What\nAdds a.\n\n# Checks", "lacks the heading"],
    ["# Checks\n\n## What\nAdds a.\n\n## Screenshots", "is out of order"],
  ] as const) {
    const r = await openedBody({ template: TEMPLATE, filled, shots: true });
    same(r.body);
    expect(r.logged).toHaveLength(1);
    expect(r.logged[0]).toContain(why);
  }
});

test("an updated PR gets its body again, with the shots", async () => {
  const h = await setup();
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.opened).toBe(0);
  expect(h.calls.described[0]).toContain("## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/");
});

test("an updated PR replaces only its Screenshots section, so a hand-edited body survives", async () => {
  const edited =
    "My own summary, edited by hand.\n\n## Notes\nKeep this.\n\n## Screenshots\n\n![old](https://example.com/old.png)\n\n## Test plan\nAlso keep this.";
  const h = await setup({ prBody: edited });
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.opened).toBe(0);
  const sent = h.calls.described[0]!;
  expect(sent).toStartWith(
    "My own summary, edited by hand.\n\n## Notes\nKeep this.\n\n## Screenshots\n\n![thread folded · 130x36](https://github.com/o/r/blob/",
  );
  expect(sent).toEndWith("\n\n## Test plan\nAlso keep this.");
  expect(sent).not.toContain("old.png");
});

test("an updated PR with no Screenshots section gets one added to the end of its edited body", async () => {
  const h = await setup({ prBody: "Edited by hand." });
  await handedShots(h);
  await h.stage.run(h.task);
  expect(h.calls.described[0]).toStartWith("Edited by hand.\n\n## Screenshots\n\n![thread folded");
});

const REVIEW = (summary: string) => JSON.stringify([{ verdict: "approve", risk: "low", summary, findings: [] }]);
const held: Setup = { merge: { maxRisk: "none" } };

/** T1's PR opened by Orbit, with a forge that keeps the body as GitHub would. rework hands in a new template and verdict. */
async function reworked(o: Setup & { shots?: boolean; template?: boolean } = {}) {
  const h = await setup(o);
  const pr = { body: "" };
  h.forge.open = async (_c, _b, _t, body) => {
    pr.body = body;
    return PR;
  };
  h.forge.body = async () => pr.body;
  h.forge.describe = async (_c, _pr, body) => {
    h.calls.described.push(body);
    pr.body = body;
    return undefined;
  };
  if (o.template !== false) await Bun.write(join(h.repo, ".github/pull_request_template.md"), "## What\n");
  await h.store.write("T1", "spec.md", "THE SPEC");
  if (o.shots) await handedShots(h);
  await takePrDescription(h.store, h.task, { prDescription: "## What\nAdds a." });
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run(await h.load());
  const rework = async (text: string) => {
    await takePrDescription(h.store, h.task, { prDescription: `## What\n${text}` });
    await h.store.write("T1", "review.json", REVIEW(`reviewed ${text}`));
    await h.stage.run(await h.load());
  };
  return { ...h, onPr: pr, rework };
}

test("a reworked PR's description is rewritten with the latest template and verdicts, with or without shots, again and again", async () => {
  for (const shots of [false, true]) {
    const h = await reworked({ ...held, shots });
    for (const text of ["Second.", "Third."]) {
      // GitHub can hand back other line endings and trailing space.
      h.onPr.body = h.onPr.body.replace(/\n/g, "  \r\n") + "\r\n";
      await h.rework(text);
      expect(h.onPr.body).toStartWith(`## What\n${text}\n\n### Review\n\n`);
      expect(h.onPr.body).toContain(`reviewed ${text}`);
      expect(h.onPr.body).not.toContain("Adds a.");
      expect(h.onPr.body.includes("## Screenshots")).toBe(shots);
    }
    expect(h.calls.described).toHaveLength(2);
    expect(h.calls.opened).toBe(0);
  }
});

test("Orbit is linked in the AI usage section when the PR opens and each time its description is rewritten", async () => {
  const linked = "## AI usage\nClaude Code through [Orbit](https://github.com/olimorris/orbit). Orbit ran it.";
  const { body } = await openedBody({
    template: "## What\n",
    filled: "## What\nFor Orbit.\n\n## AI usage\nClaude Code through Orbit. Orbit ran it.",
  });
  expect(body).toStartWith("## What\nFor Orbit.\n\n### Review\n\n");
  expect(body).toEndWith(linked);
  const h = await reworked(held);
  for (const text of ["Second", "Third"]) {
    await h.rework(`${text} for Orbit.\n\n## AI usage\nClaude Code through Orbit. Orbit ran it.`);
    expect(h.onPr.body).toStartWith(`## What\n${text} for Orbit.\n\n### Review\n\n`);
    expect(h.onPr.body).toEndWith(linked);
  }
});

test("with no template, the rewrite has the spec and the latest verdicts", async () => {
  const h = await reworked({ ...held, template: false });
  await h.store.write("T1", "spec.md", "THE NEW SPEC");
  await h.rework("Second.");
  expect(h.onPr.body).toStartWith("THE NEW SPEC\n\n## Review\n\n");
  expect(h.onPr.body).toContain("reviewed Second.");
});

test("an edited description, or one with no record, keeps its text and gets only new Screenshots, on every rework", async () => {
  for (const shots of [false, true]) {
    for (const record of [true, false]) {
      const h = await reworked({ ...held, shots });
      if (record) h.onPr.body = h.onPr.body.replace("Adds a.", "Edited by hand.");
      else await rm(join(h.store.dir("T1"), "pr-body.md"));
      const theirs = h.onPr.body.split("\n\n## Screenshots")[0]!;
      for (const text of ["Second.", "Third."]) {
        await h.rework(text);
        expect(h.onPr.body.split("\n\n## Screenshots")[0]).toBe(theirs);
      }
      expect(h.calls.described).toHaveLength(shots ? 2 : 0);
    }
  }
});

test("the rewrite still happens when a reload came during the worker's turn in the rebase that updates the PR", async () => {
  const h = await reworked(held);
  await takePrDescription(h.store, h.task, { prDescription: "## What\nRebased." });
  const joined = { then: "rebaseCheck", merge: { path: "update", verdicts: [], branch: "main" } } as unknown as Joined;
  await h.stage.run(await h.load(), { why: "deliver", joined });
  expect(h.asked).toContain("unconflict T1 main");
  expect(h.onPr.body).toStartWith("## What\nRebased.");
});

test("a merged PR's description isn't changed, with or without shots, and its title never is", async () => {
  for (const shots of [false, true]) {
    let merged = false;
    const h = await reworked({ ...held, shots, view: () => (merged ? { state: "MERGED" } : {}) });
    merged = true;
    await h.rework("Second.");
    expect(h.calls.described).toEqual([]);
    expect(await h.load()).toMatchObject({ status: "done" });
  }
});

test("a description that can't be read or updated is logged, and the PR still goes through the gate", async () => {
  const breaks: ((forge: Forge) => void)[] = [
    (f) => {
      f.body = async () => undefined;
    },
    (f) => {
      f.body = async () => {
        throw new Error("no network");
      };
    },
    (f) => {
      f.describe = async () => "refused";
    },
    (f) => {
      f.describe = async () => {
        throw new Error("no network");
      };
    },
  ];
  for (const broken of breaks) {
    const h = await reworked(held);
    broken(h.forge);
    await h.store.save({ ...(await h.load()), status: "working", gate: undefined });
    initLog(h.repo, {});
    try {
      await h.rework("Second.");
    } finally {
      stopLog();
    }
    const logged = (await Bun.file(join(h.repo, ".orbit/state/log.jsonl")).text())
      .split("\n")
      .filter((l) => l.includes("pr_describe_failed"));
    expect(logged).toHaveLength(1);
    expect(await h.load()).toMatchObject({ status: "needs-you", gate: expect.anything() });
    expect(h.asked).not.toContain("block T1");
  }
});

test("when the shots fail to push, the PR still opens and its body lists the names", async () => {
  const h = await setup();
  await handedShots(h);
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  // Origin can't take the push, but the PR opens on the forge's own word.
  await $`git remote set-url --push origin ${"/nonexistent/origin.git"}`.cwd(h.repo).quiet();
  await h.stage.run(await h.load());
  expect(h.calls.opened).toBe(1);
  expect(h.calls.bodies[0]).toContain("## Screenshots\n\n- thread folded · 130x36");
  expect(h.calls.bodies[0]).not.toContain("![");
});

test("a task with no shots has no Screenshots section", async () => {
  const h = await setup();
  await h.store.save({ ...h.task, pr: undefined, prBase: undefined });
  await h.stage.run(await h.load());
  expect(h.calls.bodies[0]).not.toContain("Screenshots");
});

import { afterAll, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  FILLED,
  findTemplate,
  headings,
  linkOrbit,
  placeReview,
  placeShots,
  sameBody,
  takePrDescription,
  templateLine,
  unusable,
} from "../src/tasks/results/pr-template.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { tempDir } from "./temp.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = tempDir("orbit-template-");
  dirs.push(d);
  return d;
};

test("the template is found in .github, then the root, then docs, in any letter case", async () => {
  const dir = await tmp();
  expect(findTemplate(dir)).toBeUndefined();
  expect(templateLine(dir)).toBe("");
  expect(templateLine(undefined)).toBe("");
  // A folder of several templates isn't a default one.
  await Bun.write(join(dir, ".github/PULL_REQUEST_TEMPLATE/bug.md"), "x");
  await mkdir(join(dir, ".github/pull_request_template.md"));
  await Bun.write(join(dir, "my_pull_request_template.md"), "x");
  expect(findTemplate(dir)).toBeUndefined();
  for (const path of [
    "docs/Pull_Request_Template.TXT",
    "docs/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.txt",
  ]) {
    await Bun.write(join(dir, path), "x");
    expect(findTemplate(dir)).toBe(path);
    expect(templateLine(dir)).toContain(`template: ${path}.`);
  }
});

test("headings are read as markdown does, without those in code or comments", () => {
  expect(
    headings(
      "# A #\r\ntext\n##  B   b <!-- required -->\n#not one\n<!--\n## Hidden\n-->\n```md\n## Code\n```\nUse `<!--` here\n### C\n`x -->`\n",
    ),
  ).toEqual(["# A", "## B b", "### C"]);
  expect(headings("Title\n===\n\nSub\n---\n\n- item\n---\n\n---\n")).toEqual(["# Title", "## Sub"]);
  expect(headings("## A\n~~~\n## open")).toEqual(["## A"]);
});

test("a filled template is usable with all the headings in order, and more besides", () => {
  const template = "## What\n\n## Why\n\n## What\n";
  expect(unusable(template, "## What\na\n## Extra\n## Why\nb\n## What\nc")).toBeUndefined();
  expect(unusable("Say what changed.", "It changed.")).toBeUndefined();
  expect(unusable(template, undefined)).toContain("didn't hand in");
  expect(unusable("no headings", " \n")).toContain("is empty");
  expect(unusable(template, "## What\n## What")).toBe('it lacks the heading "## Why"');
  expect(unusable(template, "## Why\n## What")).toBe('its heading "## Why" is out of order');
});

test("a later description replaces the kept one, and a hand-in without one leaves it", async () => {
  const store = new TaskStore(await tmp());
  const task: Task = { id: "T1", title: "x", stage: "build", status: "working", owned: [] };
  const value: Record<string, unknown> = { summary: "s", prDescription: "## A\r\none\n" };
  await takePrDescription(store, task, value);
  expect(value).toEqual({ summary: "s" });
  expect(await store.read("T1", FILLED)).toBe("## A\none");
  for (const v of [{}, { prDescription: 3 }]) await takePrDescription(store, task, v);
  expect(await store.read("T1", FILLED)).toBe("## A\none");
  await takePrDescription(store, task, { prDescription: "## A\ntwo" });
  expect(await store.read("T1", FILLED)).toBe("## A\ntwo");
});

test("placing the shots keeps what follows the section", () => {
  const section = "## Screenshots\n\nNEW";
  expect(placeShots("## Screenshots\nOLD\n\n# Checks\nx", section)).toBe("## Screenshots\n\nNEW\n\n# Checks\nx");
  expect(placeShots("## Screenshots\nOLD\n\nBuilds on T1 (x).\n\n## Review", section)).toBe(
    "## Screenshots\n\nNEW\n\nBuilds on T1 (x).\n\n## Review",
  );
  expect(placeShots("# Top\n\n## Screenshots\nOLD\n\n## Review\nok", section)).toBe(
    "# Top\n\n## Screenshots\n\nNEW\n\n## Review\nok",
  );
  expect(placeShots("# Top", section)).toBe("# Top\n\n" + section);
});

test("a Screenshots heading in a comment or code block isn't the section, and a hidden heading doesn't end one", () => {
  const section = "## Screenshots\n\nNEW";
  for (const hidden of ["<!--\n## Screenshots\nAdd if UI changed\n-->", "```md\n## Screenshots\nlike this\n```"]) {
    expect(placeShots(`## What\nx\n\n${hidden}\n\n## Review\nok`, section)).toBe(
      `## What\nx\n\n${hidden}\n\n## Review\nok\n\n${section}`,
    );
    expect(placeShots(`${hidden}\n\n## Screenshots\nOLD\n\n## Review\nok`, section)).toBe(
      `${hidden}\n\n${section}\n\n## Review\nok`,
    );
  }
  expect(placeShots("## Screenshots\n<!--\n## Before\n# After\n-->\nOLD\n\n## Review\nok", section)).toBe(
    `${section}\n\n## Review\nok`,
  );
});

test("the review goes at the end of the Summary section, one heading level below it", () => {
  const place = (body: string) => placeReview(body, "Builds on T1 (x).", ["- ok"]);
  const block = (level: string) => `Builds on T1 (x).\n\n${level} Review\n\n- ok`;
  expect(place("## Why\nx\n\n## Summary\ny\n\n### Sub\nz\n\n## Next\nn")).toBe(
    `## Why\nx\n\n## Summary\ny\n\n### Sub\nz\n\n${block("###")}\n\n## Next\nn`,
  );
  expect(place("# SUMMARY\ny\n\n## Sub\nz\n\n# Next")).toBe(`# SUMMARY\ny\n\n## Sub\nz\n\n${block("##")}\n\n# Next`);
  expect(place("## Intro\n\n### summary\ny\n\n## Next")).toBe(
    `## Intro\n\n### summary\ny\n\n${block("####")}\n\n## Next`,
  );
  expect(place("Summary\n---\ny\n\nNext\n===\nn")).toBe(`Summary\n---\ny\n\n${block("###")}\n\nNext\n===\nn`);
  // Only the whole title counts, and the first one wins.
  expect(place("## A summary\ny\n\n## Next")).toBe(`## A summary\ny\n\n${block("###")}\n\n## Next`);
  expect(place("## Summary\na\n\n## Summary\nb")).toBe(`## Summary\na\n\n${block("###")}\n\n## Summary\nb`);
  expect(placeReview("## Summary\ny", "", ["- a", "- b"])).toBe("## Summary\ny\n\n### Review\n\n- a\n\n- b");
});

test("with no Summary the review ends the first section, and with no headings the body", () => {
  expect(placeReview("Intro\n\n## What\nx\n\n## Next\nn", "", ["- ok"])).toBe(
    "Intro\n\n## What\nx\n\n### Review\n\n- ok\n\n## Next\nn",
  );
  expect(placeReview("# Title\n\n## What\nx", "", ["- ok"])).toBe("# Title\n\n## What\nx\n\n## Review\n\n- ok");
  expect(placeReview("Just text.", "Builds on T1 (x).", ["- ok"])).toBe(
    "Just text.\n\nBuilds on T1 (x).\n\n## Review\n\n- ok",
  );
});

test("a heading in a comment or code block neither starts nor ends the review's section", () => {
  for (const hidden of ["<!--\n## Summary\n-->", "```md\n## Summary\n```"]) {
    expect(placeReview(`${hidden}\n\n## What\nx\n\n${hidden}\n\n## Next`, "", ["- ok"])).toBe(
      `${hidden}\n\n## What\nx\n\n${hidden}\n\n### Review\n\n- ok\n\n## Next`,
    );
  }
});

test("two bodies are the same whatever their line endings and trailing space, and differ on anything else", () => {
  expect(sameBody("## A\nx\n\ny", "## A  \r\nx\t\r\n\r\ny\r\n\r\n  ")).toBe(true);
  for (const other of ["## A\nx\ny", "## A\n x\n\ny", "## A\nx\n\nz", "## A\nx\n\n\ny", ""])
    expect(sameBody("## A\nx\n\ny", other)).toBe(false);
});

const LINKED = "[Orbit](https://github.com/olimorris/orbit)";

test("the first plain mention of Orbit in the AI usage section links to its repo, and only that one", () => {
  const body = (o: string) =>
    `## Summary\nOrbit does x.\n\n## AI usage\n\nusing Claude Code through ${o}. Orbit ran it.\n\n## Checklist\nOrbit`;
  expect(linkOrbit(body("Orbit"))).toBe(body(LINKED));
  expect(linkOrbit(body(LINKED))).toBe(body(LINKED));
  for (const heading of ["# ai usage", "#### AI USAGE ##", "AI Usage\n---"]) {
    expect(linkOrbit(`${heading}\nOrbit's agents\n`)).toBe(`${heading}\n${LINKED}'s agents\n`);
  }
  expect(linkOrbit("## AI usage\n### Tools\n**Orbit**\n## Next\nOrbit")).toBe(
    `## AI usage\n### Tools\n**${LINKED}**\n## Next\nOrbit`,
  );
  expect(linkOrbit("## AI usage\n_Orbit_")).toBe(`## AI usage\n_${LINKED}_`);
  expect(linkOrbit("## AI usage\n- Claude\n\n    through Orbit")).toBe(
    `## AI usage\n- Claude\n\n    through ${LINKED}`,
  );
});

test("Orbit in code, a comment, another link or a longer word is skipped for the next plain mention", () => {
  for (const other of [
    "`Orbit`",
    "``a ` Orbit``",
    "```\nOrbit\n```",
    "- x\n\n    ```\n    a\n\n    Orbit\n    ```",
    "text\n\n    Orbit code\n",
    "<code>Orbit</code>",
    "<!-- Orbit -->",
    "<!--\nOrbit\n-->",
    "[the Orbit docs](https://example.com)",
    "[docs](https://example.com/Orbit)",
    "[docs][Orbit]",
    "![Orbit](a.png)",
    "[![Orbit](a.png)](https://example.com)",
    "https://example.com/Orbit",
    "<https://example.com/Orbit>",
    '<a href="https://example.com">the Orbit site</a>',
    "[docs]: https://example.com/Orbit",
    "https://github.com/olimorris/orbit/issues/3",
    "https://github.com/olimorris/orbit.nvim",
    "Orbital",
    "myOrbit",
    "Orbit2",
    "my_Orbit",
    "Orbit-like",
    "Orbit.ts",
    "orbit",
  ]) {
    expect(linkOrbit(`## AI usage\n${other}`)).toBe(`## AI usage\n${other}`);
    expect(linkOrbit(`## AI usage\n${other}\n\nThrough Orbit.`)).toBe(`## AI usage\n${other}\n\nThrough ${LINKED}.`);
  }
});

test("a description that already links Orbit, or has no AI usage section or mention, is unchanged", () => {
  for (const body of [
    "",
    "Orbit",
    "## Summary\nOrbit",
    "## AI usage\nNone",
    "## AI usage notes\nOrbit",
    "<!--\n## AI usage\n-->\nOrbit",
    "## AI usage\nOrbit, see https://github.com/olimorris/orbit.",
    "## AI usage\n[this tool](https://github.com/olimorris/orbit/) is Orbit",
    "## AI usage\nOrbit is [Orbit](https://example.com)",
    "## AI usage\n[Orbit][1] and Orbit\n\n[1]: https://example.com",
    "## AI usage\n[Orbit] and Orbit\n\n## Links\n[orbit]: https://example.com",
  ])
    expect(linkOrbit(body)).toBe(body);
});

test("text made to slow a pattern down is still read quickly", () => {
  const quick = (run: () => unknown, result: unknown) => {
    const start = performance.now();
    expect(run()).toBe(result);
    expect(performance.now() - start).toBeLessThan(1000);
  };
  const usage = (text: string) => `## AI usage\n${text}\n\nThrough Orbit.`;
  const linked = (text: string) => `## AI usage\n${text}\n\nThrough ${LINKED}.`;
  for (const text of ["[[]" + "()[]".repeat(10_000), "[ " + "[](x[])".repeat(10_000)])
    quick(() => linkOrbit(usage(text)), linked(text));
  const spaces = " ".repeat(50_000);
  // A line separator keeps the line from being a heading, so every way to split the spaces was tried.
  quick(() => headings(`# A\n# ${spaces}x\u2028`).join(), "# A");
  quick(() => headings(`# a${spaces}x ##`).join(), "# a x");
  quick(() => sameBody(`a${spaces}x  `, `a${spaces}x`), true);
  quick(
    () => placeShots(`## Screenshots\na${spaces}x\n\n## Next`, "## Screenshots\nNEW"),
    "## Screenshots\nNEW\n\n## Next",
  );
});

test("a worker sent back is asked for an updated prDescription", async () => {
  const dir = await tmp();
  expect(templateLine(dir, true)).toBe("");
  await Bun.write(join(dir, "pull_request_template.md"), "## What\n");
  expect(templateLine(dir, true)).toContain(
    "template: pull_request_template.md. Send an updated prDescription with submit_build",
  );
});

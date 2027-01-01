// The one reading of .orbit/workflow.yaml: text in, and its values, problems and sources out.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentNames } from "../src/agents/registry.ts";
import { autonomyTable, type Autonomy } from "../src/config/autonomy.ts";
import { pendingChange, proposeChange } from "../src/config/change.ts";
import { defaultWorkflow, loadWorkflow } from "../src/config/workflow.ts";
import { readWorkflow } from "../src/config/workflow-reading.ts";
import { tempDir } from "./temp.ts";

const FILE = ".orbit/workflow.yaml";
const read = (text: string | undefined, autonomy: Autonomy = "balanced") =>
  readWorkflow(text, {
    defaultAgent: "claude",
    level: autonomyTable[autonomy],
    agents: { names: agentNames, skipped: [] },
  });
const stops = (text: string) => read(text).problems.lifecycle.map((p) => p.message);

const REVIEWERS_AS_MAP = "stages:\n  review:\n    reviewers:\n      agent: codex\n";
const SKILLS_AS_TEXT =
  "stages:\n  build:\n    implement:\n      model: opus\n      instructions:\n        skills: pdf\n";
const CHECKS_AS_TEXT = "done:\n  checks: bun run test\n  criteria: [Has a test.]\n";
const UNKNOWN_KEY = "stagess:\n  spec: {}\nsharedDocs: [a.md]\n";

test("reviewers as a map is a problem, and the default reviewers stand in", () => {
  const { workflow, problems } = read(REVIEWERS_AS_MAP);
  expect(problems).toEqual({
    unknownAgents: [],
    lifecycle: [{ file: FILE, message: `${FILE}: stages.review.reviewers must be a list, not a map.` }],
    skipped: [],
  });
  expect(workflow).toEqual(defaultWorkflow);
});

test("instructions.skills as text is a problem, and the rest of the role is still read", () => {
  const { workflow, problems } = read(SKILLS_AS_TEXT);
  expect(problems.lifecycle.map((p) => p.message)).toEqual([
    `${FILE}: stages.build.implement.instructions.skills must be a list, not text.`,
  ]);
  expect(workflow.implement).toMatchObject({ agent: "claude", model: "opus" });
  expect(workflow.implement.instructions).toBeUndefined();
});

test("done.checks as text is a problem, and there are no checks", () => {
  const { workflow, problems } = read(CHECKS_AS_TEXT);
  expect(problems.lifecycle.map((p) => p.message)).toEqual([`${FILE}: done.checks must be a list, not text.`]);
  expect(workflow.done).toMatchObject({ checks: [], criteria: ["Has a test."] });
});

test("an unknown top-level key is a problem that names it, and the rest of the file is still read", () => {
  const { workflow, problems } = read(UNKNOWN_KEY);
  expect(problems.lifecycle).toHaveLength(1);
  expect(problems.lifecycle[0]!.message).toStartWith(
    `${FILE}: has the unknown top-level key stagess. It takes commits,`,
  );
  expect(workflow.sharedDocs).toEqual(["a.md"]);
  expect(stops("one: 1\ntwo: 2\n")).toEqual([expect.stringContaining("the unknown top-level keys one, two.")]);
});

test("update_config refuses each of the four before it asks, and saves nothing", async () => {
  const [repo, home] = [tempDir("wr-"), tempDir("wr-")];
  for (const content of [REVIEWERS_AS_MAP, SKILLS_AS_TEXT, CHECKS_AS_TEXT, UNKNOWN_KEY]) {
    const [message] = stops(content);
    expect(message).toBeDefined();
    await expect(proposeChange(repo, FILE, { content }, home)).rejects.toThrow(
      `Nothing was asked and nothing changed.\n- ${message}`,
    );
  }
  expect(pendingChange(repo)).toBeUndefined();
  expect(existsSync(join(repo, FILE))).toBe(false);
});

test("a wrong shape is reported wherever the file can hold it", () => {
  const instructions = "instructions: { skills: a, rules: { always: b, never: { c: d } } }";
  const inInstructions = (at: string) => [
    `${FILE}: ${at}.instructions.rules.always must be a list, not text.`,
    `${FILE}: ${at}.instructions.rules.never must be a list, not a map.`,
    `${FILE}: ${at}.instructions.skills must be a list, not text.`,
  ];
  const inStage = (at: string) => [...inInstructions(at), `${FILE}: ${at}.checks must be a list, not a number.`];
  const inReview = (at: string) => [`${FILE}: ${at}.reviewers must be a list, not true.`, ...inStage(at)];

  const step = `{ checks: 5, ${instructions} }`;
  expect(
    stops(`stages:
  spec: ${step}
  build: { research: ${step}, design: ${step}, implement: { ${instructions} } }
  review: { reviewers: true }
`),
  ).toEqual([
    ...inStage("stages.spec"),
    ...inStage("stages.build.research"),
    ...inStage("stages.build.design"),
    ...inInstructions("stages.build.implement"),
    `${FILE}: stages.review.reviewers must be a list, not true.`,
  ]);

  const stage = (kind: string) => `{ kind: ${kind}, checks: 5, ${instructions} }`;
  const review = `{ kind: review, reviewers: true, checks: 5, ${instructions} }`;
  const stages = `[${["spec", "report", "build"].map(stage).join(", ")}, ${review}, { kind: merge }]`;
  const inStages = (block: string) => [
    ...["spec", "report", "build"].flatMap((name) => inStage(`${block}.${name}`)),
    ...inReview(`${block}.review`),
  ];
  expect(stops(`lifecycle: ${stages}\n`)).toEqual(inStages("lifecycle"));
  expect(stops(`defaultLifecycle: fix\nlifecycles:\n  fix: { when: Always., stages: ${stages} }\n`)).toEqual(
    inStages("lifecycles.fix"),
  );
  expect(stops(`workflows:\n  audit: { target: pr, steps: [${stage("report")}, ${review}] }\n`)).toEqual([
    ...inStage("workflows.audit.report"),
    ...inReview("workflows.audit.review"),
  ]);
});

test("a list left empty counts as unset", () => {
  const { workflow, problems } = read(
    "done:\n  checks:\nstages:\n  review:\n    reviewers:\n  spec:\n    checks:\n    instructions: { skills: , rules: { always: } }\n",
  );
  expect(problems).toEqual({ unknownAgents: [], lifecycle: [], skipped: [] });
  expect(workflow).toEqual(defaultWorkflow);
});

test("rules that aren't a map are skipped with a warning", () => {
  const { workflow, problems } = read("stages:\n  spec:\n    instructions: { rules: [1, two], prompt: Hi. }\n");
  expect(problems.lifecycle).toEqual([]);
  expect(problems.skipped.map((p) => p.message)).toEqual([
    `${FILE}: stages.spec.instructions.rules isn't a map with always and never, so it's skipped.`,
  ]);
  expect(workflow.spec.instructions).toBe("Hi.");
});

test("every top-level key in the guide's table is accepted, and so is merge:", async () => {
  const guide = await Bun.file(join(import.meta.dir, "../docs/guide/configuration.md")).text();
  const table = guide.split("## Workflow settings")[1]!.split("\n## ")[0]!;
  const names = table
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((line) => [...line.split("|")[1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.split(".")[0]!));
  const keys = [...new Set([...names, "merge"])];
  expect(keys.length).toBeGreaterThan(8);
  for (const key of keys) expect(stops(`${key}: {}\n`).filter((m) => m.includes("unknown top-level"))).toEqual([]);
});

test("a top-level addedAgents: only warns", () => {
  const { problems } = read("addedAgents: []\n");
  expect(problems.lifecycle).toEqual([]);
  expect(problems.skipped.map((p) => p.message)).toEqual([
    `${FILE}: addedAgents is skipped. Orbit reads it only from ~/.config/orbit/config.json.`,
  ]);
});

test("each value says whether it came from the file, the autonomy level or Orbit's default", () => {
  const { workflow, sourceOf, settings } = read(
    "stages:\n  spec: { advance: auto }\n  review: { reviewers: [{ agent: codex }] }\n  merge: { cooldownMinutes: 5 }\nsharedDocs: [a.md]\n",
    "hands-off",
  );
  const [spec, , review] = workflow.lifecycle;
  expect(sourceOf(spec!, "advance")).toBe("workflow");
  expect(sourceOf(review!, "advance")).toBe("level");
  expect(sourceOf(workflow.reviewers[0]!, "agent")).toBe("workflow");
  expect(sourceOf(workflow.reviewers[0]!, "model")).toBe("default");
  expect(sourceOf(workflow.merge, "cooldownMinutes")).toBe("workflow");
  expect(sourceOf(workflow.merge, "maxRisk")).toBe("level");
  expect(sourceOf(workflow.done, "checks")).toBe("default");
  expect(settings.get("sharedDocs")).toEqual({ value: ["a.md"], from: "workflow" });
  expect(settings.get("owned.alsoEditable")!.from).toBe("level");
});

test("no file gives the defaults, and text that isn't YAML gives them with the parser's error", async () => {
  expect(read(undefined)).toMatchObject({ workflow: defaultWorkflow });
  const broken = read("stages: [unclosed");
  expect(broken.invalidYaml).toBeInstanceOf(Error);
  expect(broken.workflow).toEqual(defaultWorkflow);
  const [repo, home] = [tempDir("wr-"), tempDir("wr-")];
  await Bun.write(join(repo, FILE), "stages: [unclosed");
  await expect(loadWorkflow(repo, home)).rejects.toThrow(broken.invalidYaml!.message);
});

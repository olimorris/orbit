import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ignoreOrbitFiles } from "../tasks/git.ts";

/** The package manager's run command, from the lockfile. */
async function runner(repo: string): Promise<string> {
  const has = (f: string) => Bun.file(join(repo, f)).exists();
  if ((await has("bun.lock")) || (await has("bun.lockb"))) return "bun run";
  if (await has("pnpm-lock.yaml")) return "pnpm run";
  if (await has("yarn.lock")) return "yarn";
  return "npm run";
}

/** Done checks from package.json scripts that look like tests, types or lint. */
async function detectChecks(repo: string): Promise<string[]> {
  const pkg = Bun.file(join(repo, "package.json"));
  if (!(await pkg.exists())) return [];
  const scripts = Object.keys((await pkg.json()).scripts ?? {});
  const run = await runner(repo);
  return ["test", "typecheck", "lint"].filter((s) => scripts.includes(s)).map((s) => `${run} ${s}`);
}

/** The top of both workflow.yaml files: the header and the done block. */
function head(checks: string[], order: string): string {
  const list = checks.length ? checks.map((c) => `    - ${c}`).join("\n") : "    # - npm test";
  return `# Orbit's lifecycle for this repo. Commit it, so everyone shares one setup.
# ${order}

# What "done" means for every task.
done:
  # Commands that must pass in the task's worktree before review.
  checks:
${list}
  # Written criteria the reviewers judge, on top of each task's own spec.
  criteria: []
`;
}

export function workflowYaml(checks: string[]): string {
  return `${head(checks, "Stages run in order: plan -> spec -> build -> review -> merge.")}
stages:
  spec:
    # Unset, your autonomy level decides: each spec waits for you, or the orchestrator may approve it.
    # advance: approve   # approve: each spec waits for you. auto: it goes straight to build
    # The spec agent drafts each spec from the orchestrator's brief. Defaults to defaultAgent (else claude) and its default model.
    # agent: claude
    # model: opus
    # instructions:
    #   skills: [grilling]
    # checks: []
    # The spec template is .orbit/spec.md here, else ~/.config/orbit/spec.md, else a built-in one.
  build:
    implement:
      agent: claude
      model: sonnet
      # instructions:
      #   skills: [pull-request]
      #   rules:
      #     never: [Weaken a test to make it pass]
  review:
    # A task passes when every reviewer approves. Different models give a second opinion.
    reviewers:
      - agent: claude
        model: opus
      - agent: claude
        model: sonnet
  # When Orbit's own code merges a task's PR. Every PR opens as a draft. With maxRisk none, you merge every PR.
  # merge:
  #   maxRisk: none          # none, low, medium or high: the highest reviewer risk Orbit merges by itself
  #   protect: [".github/**", "**/migrations/**"]   # a PR touching these always waits for you
  #   maxLines: 400
  #   maxFiles: 15
  #   cooldownMinutes: 0     # how long to wait between merges
  #   requiredChecks: [ci]   # checks that must pass. Unset, Orbit reads GitHub's required checks
`;
}

/** workflow.yaml as a lifecycle: list, with the same settings as workflowYaml. */
export function lifecycleYaml(checks: string[]): string {
  return `${head(checks, "You plan with the orchestrator, then each task runs the stages below in list order.")}
# Each stage has a kind: spec, report, build, review or merge. A name defaults to the kind.
lifecycle:
  - kind: spec
    # Unset, your autonomy level decides: each spec waits for you, or the orchestrator may approve it.
    # advance: approve   # approve: each spec waits for you. auto: it goes straight to build
    # The spec agent drafts each spec from the orchestrator's brief. Defaults to defaultAgent (else claude) and its default model.
    # agent: claude
    # model: opus
    # instructions:
    #   skills: [grilling]
    # checks: []
    # The spec template is .orbit/spec.md here, else ~/.config/orbit/spec.md, else a built-in one.

  - kind: build
    agent: claude
    model: sonnet
    # instructions:
    #   skills: [pull-request]
    #   rules:
    #     never: [Weaken a test to make it pass]

  - kind: review
    # A task passes when every reviewer approves. Different models give a second opinion.
    reviewers:
      - agent: claude
        model: opus
      - agent: claude
        model: sonnet

  - kind: merge
    # When Orbit's own code merges a task's PR. Every PR opens as a draft. With maxRisk none, you merge every PR.
    # maxRisk: none          # none, low, medium or high: the highest reviewer risk Orbit merges by itself
    # protect: [".github/**", "**/migrations/**"]   # a PR touching these always waits for you
    # maxLines: 400
    # maxFiles: 15
    # cooldownMinutes: 0     # how long to wait between merges
    # requiredChecks: [ci]   # checks that must pass. Unset, Orbit reads GitHub's required checks
`;
}

/** workflow.yaml with two named lifecycles (ADR 0025), with the same settings as workflowYaml. */
export function lifecyclesYaml(checks: string[]): string {
  return `${head(checks, "You plan with the orchestrator, then each task runs one of the lifecycles below, in list order.")}
# Each lifecycle says when to use it. The orchestrator picks one for each task. You can switch it while the task is at spec.
# defaultLifecycle is the one a task gets when none is picked.
defaultLifecycle: feature

# Each stage has a kind: spec, report, build, review or merge. A name defaults to the kind.
lifecycles:
  feature:
    when: New behaviour or a larger change. Gets a reviewed spec and two reviewers.
    stages:
      - kind: spec
        # approve: each spec waits for you on its card. auto: it goes straight to build.
        advance: approve
        # The spec agent drafts each spec from the orchestrator's brief. Defaults to defaultAgent (else claude) and its default model.
        # agent: claude
        # model: opus
        # instructions:
        #   skills: [grilling]
        # checks: []
        # The spec template is .orbit/spec.md here, else ~/.config/orbit/spec.md, else a built-in one.

      - kind: build
        agent: claude
        model: sonnet
        # instructions:
        #   skills: [pull-request]
        #   rules:
        #     never: [Weaken a test to make it pass]

      - kind: review
        # A task passes when every reviewer approves. Different models give a second opinion.
        reviewers:
          - agent: claude
            model: opus
          - agent: claude
            model: sonnet

      - kind: merge
        # When Orbit's own code merges a task's PR. Every PR opens as a draft. With maxRisk none, you merge every PR.
        maxRisk: none          # none, low, medium or high: the highest reviewer risk Orbit merges by itself
        # protect: [".github/**", "**/migrations/**"]   # a PR touching these always waits for you
        # maxLines: 400
        # maxFiles: 15
        # cooldownMinutes: 0     # how long to wait between merges
        # requiredChecks: [ci]   # checks that must pass. Unset, Orbit reads GitHub's required checks

  bugfix:
    when: A small fix for something broken. One reviewer.
    stages:
      - kind: spec
        advance: approve
      - kind: build
        agent: claude
        model: sonnet
      - kind: review
        reviewers:
          - agent: claude
            model: opus
      - kind: merge
`;
}

export const configJson =
  JSON.stringify(
    {
      orchestrator: { agent: "claude", model: "opus" },
      budget: { tokensPerTask: 2000000, totalTokens: 20000000 },
      workers: { max: 3 },
    },
    null,
    2,
  ) + "\n";

const setupFile = (repo: string) => join(repo, ".orbit/state/setup.json");

/** Records that /setup has run in this repo. */
export function markSetUp(repo: string) {
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  writeFileSync(setupFile(repo), JSON.stringify({ at: Date.now() }));
}

/** A file's text, or undefined when there's none. */
const textOf = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return undefined;
    throw e;
  }
};

/** A workflow.yaml with done.checks taken out, whether they're listed under it or in [ ]. */
const withoutChecks = (yaml: string) => yaml.replace(/^  checks:.*\n(?:(?: {3,}.*|  [-\]].*|[ \t]*)\n)*/m, "");

/**
 * Whether anyone has chosen this repo's config: /setup has run, or a config file exists that isn't what init writes.
 * An exact copy of the personal workflow.yaml is what init writes. So is each template whatever its done.checks, since
 * init finds those in package.json.
 */
export function isSetUp(repo: string, home = homedir()): boolean {
  if (existsSync(setupFile(repo))) return true;
  const config = textOf(join(repo, ".orbit/config.json"));
  if (config !== undefined && config !== configJson) return true;
  const workflow = textOf(join(repo, ".orbit/workflow.yaml"));
  if (workflow === undefined || workflow === textOf(join(home, ".config/orbit/workflow.yaml"))) return false;
  return ![workflowYaml, lifecycleYaml, lifecyclesYaml].some(
    (template) => withoutChecks(template([])) === withoutChecks(workflow),
  );
}

/** Writes .orbit/workflow.yaml and .orbit/config.json. Never overwrites without force. lifecycle: writes a lifecycle: list instead of stages:, and lifecycles: writes two named lifecycles. With neither, <home>/.config/orbit/workflow.yaml is copied when it exists. Returns lines to print. */
export async function init(
  repo: string,
  force = false,
  lifecycle = false,
  lifecycles = false,
  home = homedir(),
): Promise<{ ok: boolean; lines: string[] }> {
  const personal = Bun.file(join(home, ".config", "orbit", "workflow.yaml"));
  const copied = !lifecycle && !lifecycles && (await personal.exists());
  const checks = copied ? [] : await detectChecks(repo);
  const files = {
    "workflow.yaml": copied
      ? await personal.text()
      : (lifecycles ? lifecyclesYaml : lifecycle ? lifecycleYaml : workflowYaml)(checks),
    "config.json": configJson,
  };
  const existing: string[] = [];
  for (const name of Object.keys(files))
    if (await Bun.file(join(repo, ".orbit", name)).exists()) existing.push(".orbit/" + name);
  if (existing.length && !force) {
    return {
      ok: false,
      lines: [
        `${existing.join(" and ")} already exist${existing.length === 1 ? "s" : ""}. Edit ${existing.length === 1 ? "it" : "them"}, or run \`orbit init${lifecycles ? " --lifecycles" : lifecycle ? " --lifecycle" : ""} --force\` to overwrite.`,
      ],
    };
  }
  await mkdir(join(repo, ".orbit"), { recursive: true });
  for (const [name, text] of Object.entries(files)) await Bun.write(join(repo, ".orbit", name), text);
  await ignoreOrbitFiles(repo);
  return {
    ok: true,
    lines: [
      copied
        ? "Wrote .orbit/workflow.yaml: a copy of ~/.config/orbit/workflow.yaml."
        : "Wrote .orbit/workflow.yaml from the built-in template: the lifecycle and its gates.",
      "Wrote .orbit/config.json: the orchestrator's model and how many workers run at once.",
      ...(copied || checks.length ? [] : ["No checks found. Add them under `done.checks` in .orbit/workflow.yaml."]),
      "Commit .orbit/workflow.yaml. .orbit/config.json is yours: Orbit keeps it out of git. Then run `orbit doctor`.",
    ],
  };
}

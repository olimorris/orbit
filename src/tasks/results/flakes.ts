// Flakes: checks that failed and then passed on a rerun of the same code. Keeps the record, and names what flaked.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PrState } from "../../merge/forge.ts";
import { logError } from "../../log.ts";
import { errorLines } from "./failure.ts";

/** The record, from the repo's root. */
export const FLAKES_FILE = ".orbit/state/flakes.json";
/** The task file with the PR checks Orbit reran that haven't passed or failed yet (PrReruns). */
export const PR_RERUNS = "pr-reruns.json";

const MAX_THINGS = 100;
const MAX_LATEST_FLAKES = 3;
const MAX_OUTPUT_CHARS = 4000;
/** The orchestrator hears of a thing at this many flakes. */
const FLAKES_BEFORE_NEWS = 2;

/** One time a thing flaked. */
export type Flake = {
  task: string;
  /** The done check's command, or the PR check's name. */
  check: string;
  at: string;
  /** The end of the failed run's output. Missing when it couldn't be read. */
  output?: string;
};

/** What flaked: a test by the name its output gives it, or a whole check when the output names no test. */
type ThingId = { kind: "test" | "check"; name: string };

export type FlakyThing = ThingId & {
  timesFlaked: number;
  orchestratorTold: boolean;
  /** Oldest first. */
  latestFlakes: Flake[];
};

/** flakes.json. The thing that flaked longest ago comes first. */
export type FlakeRecord = { things: FlakyThing[] };

/** A check's failed run, and the output of the rerun that passed where Orbit has it. */
export type PassedOnRerun = { task: string; check: string; output?: string; passedOutput?: string };

/** A PR's failed check, with its output from before the rerun. */
export type FailedPrCheck = { name: string; output?: string };

/** counted: what this rerun has added to the record already, as its checks can pass at different times. */
type PrReruns = { head: string; checks: FailedPrCheck[]; counted: ThingId[] };

type Deps = {
  repo: string;
  taskDir: (taskId: string) => string;
  /** News that wakes the orchestrator. */
  wake: (text: string) => void;
};

/**
 * The flake record, and the PR reruns that may still add to it. Nothing here throws: a file that can't be read or written
 * is logged, and the check's result stands. Every change is made with no await, so none is lost or made twice.
 */
export class Flakes {
  constructor(private deps: Deps) {}

  /** A check failed, then passed on a rerun. */
  passedOnRerun(failed: PassedOnRerun) {
    this.logged(failed.task, () => this.add([failed], []));
  }

  /** Orbit is about to rerun these failed checks. Kept in a file, as they can pass after a restart. */
  prChecksRerun(taskId: string, head: string, failed: FailedPrCheck[]) {
    this.logged(taskId, () => {
      const names = failed.map((c) => c.name);
      const saved = this.prReruns(taskId);
      const earlier = saved?.head === head ? saved : undefined;
      const stillWaiting = (earlier?.checks ?? []).filter((c) => !names.includes(c.name));
      const own = failed.map((c) => ({ ...c, output: c.output && linesOfCheck(c.output, c.name, names) }));
      this.savePrReruns(taskId, { head, checks: [...stillWaiting, ...own], counted: earlier?.counted ?? [] });
    });
  }

  /** GitHub didn't rerun these checks after all. */
  prChecksNotRerun(taskId: string, names: string[]) {
    this.logged(taskId, () => {
      const saved = this.prReruns(taskId);
      if (saved) this.savePrReruns(taskId, { ...saved, checks: saved.checks.filter((c) => !names.includes(c.name)) });
    });
  }

  /**
   * GitHub says this of the task's PR. Each rerun check that passed is a flake. One that failed is forgotten, so a later
   * pass, such as after someone else's rerun, isn't counted.
   */
  prSeen(taskId: string, { state, sha, checks }: PrState) {
    if (!sha || !checks) return;
    this.logged(taskId, () => {
      const saved = this.prReruns(taskId);
      if (!saved) return;
      if (state !== "OPEN" || sha !== saved.head) return this.removePrReruns(taskId);
      const resultOf = (name: string) => {
        const states = checks.filter((c) => c.name === name).map((c) => c.state);
        if (states.includes("fail")) return "failed";
        return states.length && states.every((s) => s === "pass") ? "passed" : "waiting";
      };
      const passed = saved.checks.filter((c) => resultOf(c.name) === "passed");
      const waiting = saved.checks.filter((c) => resultOf(c.name) === "waiting");
      if (waiting.length === saved.checks.length) return;
      // Saved before the record, so a failure part way can't count a rerun twice.
      const flaked = passed.map((c) => ({ task: taskId, check: c.name, output: c.output }));
      const counted = [...saved.counted, ...flaked.flatMap(thingsIn)];
      this.savePrReruns(taskId, { ...saved, checks: waiting, counted });
      if (flaked.length) this.add(flaked, saved.counted);
    });
  }

  /** Adds one rerun's flakes, each thing once, and tells the orchestrator of those it should hear about. */
  private add(failed: PassedOnRerun[], counted: ThingId[]) {
    const record = this.read();
    const seen = new Set(counted.map(keyOf));
    const at = new Date().toISOString();
    for (const run of failed) {
      for (const id of thingsIn(run)) {
        if (seen.has(keyOf(id))) continue;
        seen.add(keyOf(id));
        const output = run.output?.slice(-MAX_OUTPUT_CHARS);
        addFlake(record, id, { task: run.task, check: run.check, at, ...(output ? { output } : {}) });
      }
    }
    record.things = record.things.slice(-MAX_THINGS);
    const news = record.things.filter((t) => t.timesFlaked >= FLAKES_BEFORE_NEWS && !t.orchestratorTold);
    for (const thing of news) thing.orchestratorTold = true;
    // Saved first: news that isn't on record would be sent again.
    writeJson(join(this.deps.repo, FLAKES_FILE), record);
    if (news.length) this.deps.wake(newsOf(news));
  }

  /** Throws on a file that isn't a record, so it's never written over. */
  private read(): FlakeRecord {
    const record = readJson<FlakeRecord>(join(this.deps.repo, FLAKES_FILE));
    if (!record) return { things: [] };
    if (!Array.isArray(record.things)) throw new Error(`${FLAKES_FILE} has no list of things`);
    return record;
  }

  private prRerunsFile(taskId: string) {
    return join(this.deps.taskDir(taskId), PR_RERUNS);
  }

  private prReruns(taskId: string): PrReruns | undefined {
    return readJson<PrReruns>(this.prRerunsFile(taskId));
  }

  private savePrReruns(taskId: string, reruns: PrReruns) {
    if (reruns.checks.length) writeJson(this.prRerunsFile(taskId), reruns);
    else this.removePrReruns(taskId);
  }

  private removePrReruns(taskId: string) {
    rmSync(this.prRerunsFile(taskId), { force: true });
  }

  private logged(taskId: string, change: () => void) {
    try {
      change();
    } catch (e) {
      logError("engine", "flakes", e, taskId);
    }
  }
}

const keyOf = ({ kind, name }: ThingId) => `${kind} ${name}`;

/** Undefined when there's no such file. */
function readJson<T>(file: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return undefined;
    throw e;
  }
  return JSON.parse(text);
}

/** Written beside the file and renamed over it, so a restart never leaves half of one. */
function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Moves the thing to the end of the record, as the one that flaked last. */
function addFlake(record: FlakeRecord, id: ThingId, flake: Flake) {
  const saved = record.things.find((t) => keyOf(t) === keyOf(id));
  record.things = record.things.filter((t) => t !== saved);
  record.things.push({
    ...id,
    timesFlaked: (saved?.timesFlaked ?? 0) + 1,
    orchestratorTold: saved?.orchestratorTold ?? false,
    latestFlakes: [...(saved?.latestFlakes ?? []), flake].slice(-MAX_LATEST_FLAKES),
  });
}

/** What a failed run that then passed says is flaky: the tests it names, or else the check. */
function thingsIn({ check, output, passedOutput }: PassedOnRerun): ThingId[] {
  const tests = failedTests(output ?? "", passedOutput);
  return tests.length ? tests.map((name) => ({ kind: "test", name })) : [{ kind: "check", name: check }];
}

/**
 * The lines one PR check printed. `gh run view --log-failed` prints every failed job of a run, each line starting with
 * its job's name and a tab. A check whose own lines can't be found keeps those that aren't another rerun check's.
 */
function linesOfCheck(output: string, check: string, rerunChecks: string[]): string {
  const lines = output.split("\n");
  const own = lines.filter((l) => l.startsWith(`${check}\t`));
  const notAnothers = lines.filter((l) => !rerunChecks.some((name) => l.startsWith(`${name}\t`)));
  return (own.length ? own : notAnothers).join("\n");
}

// The news

function newsOf(things: FlakyThing[]): string {
  // Tests that flaked in the same runs share their evidence, so it's given once.
  const byEvidence = Map.groupBy(things, (t) => JSON.stringify(t.latestFlakes));
  const sections = [...byEvidence.values()].map((group) => {
    const named = group.map((t) => `\`${t.name}\` has flaked ${t.timesFlaked} times.`);
    return [...named, ...group[0]!.latestFlakes.map(evidenceOf)].join("\n");
  });
  return [
    "Flaky checks: each of these failed, then passed on a rerun of the same code.",
    ...sections,
    `The full output is in ${FLAKES_FILE}. A flaky test can hide a real fault in the app. Suggest a task to find the cause, not just to make the check pass. Handle this as you would an issue an agent reports outside its task.`,
  ].join("\n\n");
}

function evidenceOf({ task, check, at, output }: Flake): string {
  const lines = errorLines(withoutLogMarks(output ?? ""));
  const shown = lines.length ? lines : ["No output on record."];
  return [`- ${task}, \`${check}\`, ${at}:`, ...shown.map((l) => `  ${l}`)].join("\n");
}

// Naming what failed

const COLOUR_CODES = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** The job, step and timestamp before each line of `gh run view --log-failed`. */
const GITHUB_LOG_PREFIX = /^[^\t\n]*\t[^\t\n]*\t\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm;

const SYMBOL_MARKER = /^[✗✘✖✕×●]\s*/;
/** What pytest and others start a line with. Only these put a reason after the name. */
const WORD_MARKER = /^FAIL(?:ED)?(?::|(?=\s|$))\s*/;
const GO_MARKER = /^(?:---|===) FAIL:\s*/;
const TAP_MARKER = /^not ok\b\s*(?:\d+\b\s*)?(?:-\s+)?/;
const BUN_MARKER = /^\(fail\)\s*/;
const END_MARKER = /\s*\.\.\.\s*FAIL(?:ED)?$/;
/** With no dots before it, only a test's full name counts, so "BUILD FAILED" names nothing. */
const END_MARKER_AFTER_FULL_NAME = /(?<=(?:::|\s[>›]\s).*)\s+FAIL(?:ED)?$/;

const DURATION = String.raw`\d[\d.,]*\s*(?:ms|µs|us|ns|s|secs?|seconds?|m|mins?|minutes?)\b`;
const BRACKETED_DURATION = new RegExp(String.raw`[([<]\s*(?:${DURATION}\s*)+[)\]>]`);
const LEADING_DURATION = new RegExp(`^${BRACKETED_DURATION.source}\\s*`);
/** Needs the space: with none, as in pytest's `test_wait[5s]`, the brackets are part of the test's name. */
const TRAILING_DURATION = new RegExp(`\\s+${BRACKETED_DURATION.source}$`);
const TAB_DURATION = new RegExp(String.raw`\t\s*${DURATION}$`);
/** Vitest's. Only after a symbol, as a test's own name can end in a time. */
const BARE_DURATION = /\s+\d+ms$/;
/** Needs the space too, as in `test_load[50%]`. */
const PERCENT_DONE = /\s+\[\s*\d+%\]$/;
/** What TAP puts after a name. */
const TAP_COMMENT = /\s+#\s*(?:time|duration|skip|todo)\b.*$/i;
/** A test expected to fail. */
const TAP_TODO = /\s#\s*(?:todo|skip)\b/i;
/** A name with no spaces outside its own [parameters], then the reason. */
const REASON = /^([^\s[]+\[.*?\]|\S+) - .*$/;

const COUNTED =
  "(?:tests?|suites?|files?|specs?|examples?|assertions?|checks?|problems?|errors?|warnings?|failures?|failed|passed|failing|passing|pass|fail|skipped|pending|todo|ignored|total|cancelled|flaky)";
const COUNTS = new RegExp(
  String.raw`\b\d+(?:\s*(?:of|/)\s*\d+)?(?:\s+${COUNTED}\b)+|\b${COUNTED}\s*[:=]\s*\d+|${DURATION}`,
  "gi",
);
const BETWEEN_COUNTS = new RegExp(String.raw`\b(?:in|of|and|${COUNTED})\b|[\s\d.,:;|/()[\]-]`, "gi");
const TRAILING_COUNTS = new RegExp(String.raw`\s*\(\d+ ${COUNTED}\b[^()]*\)$`, "i");

type FailedName = { name: string; isFile: boolean };

/** Takes off what a terminal or GitHub's log adds to a line. */
function withoutLogMarks(output: string): string {
  return output.replace(COLOUR_CODES, "").replace(GITHUB_LOG_PREFIX, "");
}

/**
 * The names of the tests a failed run's output says failed, each once, without what changes between runs. A file counts
 * only when nothing more exact is named. passedOutput: the same check's passing run. A failure it prints too isn't why
 * the first run failed.
 */
export function failedTests(output: string, passedOutput = ""): string[] {
  const inPassed = new Set(failedNames(passedOutput).map((f) => f.name));
  const failed = failedNames(output).filter((f) => !inPassed.has(f.name));
  const exact = failed.filter((f) => !f.isFile);
  return [...new Set((exact.length ? exact : failed).map((f) => f.name))];
}

function failedNames(output: string): FailedName[] {
  return withoutLogMarks(output)
    .split(/\r?\n/)
    .map(failedName)
    .filter((f) => f !== undefined);
}

/** The test or file a line says failed. Undefined when it names none. */
function failedName(rawLine: string): FailedName | undefined {
  const line = rawLine.trim().replace(TAB_DURATION, "").replace(/\s+/g, " ").replace(PERCENT_DONE, "");
  const marked = withoutMarker(line);
  if (marked === undefined) return undefined;
  const name = marked
    .replace(LEADING_DURATION, "")
    .replace(TRAILING_DURATION, "")
    .replace(TRAILING_COUNTS, "")
    // A reporter numbers a test before its [project].
    .replace(/^\d+ (?=\[)/, "")
    .trim();
  if (!namesSomething(name)) return undefined;
  // A Go subtest's name has a slash too.
  return { name, isFile: !GO_MARKER.test(line) && isFilePath(name) };
}

/** What's left of a line that starts or ends with a failure marker. Undefined when it has none. */
function withoutMarker(line: string): string | undefined {
  if (TAP_MARKER.test(line))
    return TAP_TODO.test(line) ? undefined : line.replace(TAP_MARKER, "").replace(TAP_COMMENT, "");
  if (WORD_MARKER.test(line)) return line.replace(WORD_MARKER, "").replace(REASON, "$1");
  if (SYMBOL_MARKER.test(line)) return line.replace(SYMBOL_MARKER, "").replace(BARE_DURATION, "");
  for (const marker of [BUN_MARKER, GO_MARKER]) {
    if (marker.test(line)) return line.replace(marker, "");
  }
  const timeless = line.replace(TRAILING_DURATION, "");
  for (const marker of [END_MARKER, END_MARKER_AFTER_FULL_NAME]) {
    // Rust starts each line with the word "test".
    if (marker.test(timeless)) return timeless.replace(marker, "").replace(/^test /, "");
  }
  return undefined;
}

/** What Jest prints above a file's console output, with the same marker as a failed test. */
const CONSOLE_HEADING = "Console";

/** False for a count, a heading, or a message that a file didn't run. */
function namesSomething(name: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(name) || /^\d+$/.test(name)) return false;
  if (name === CONSOLE_HEADING || name.endsWith(":") || /\bfailed to run$/i.test(name)) return false;
  const withoutCounts = name.replace(COUNTS, "");
  return withoutCounts === name || withoutCounts.replace(BETWEEN_COUNTS, "") !== "";
}

const isFilePath = (name: string) => /^\S+$/.test(name) && !name.includes("::") && /[/\\]|\.[a-z]{1,5}$/.test(name);

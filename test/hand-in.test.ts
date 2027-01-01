// What happens to a hand-in: its checks, the note of what's broken on the base, the commit and the proof. No engine.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { Paused } from "../src/tasks/reload.ts";
import { handedIn, TURN } from "./fixtures/hand-in.ts";
import { onMachine, skipSandboxWaits } from "./fixtures/srt.ts";

/** Logs the folder it ran in, then fails. The base checkout's folder is T1-base. */
const fails = (runs: string) => `basename "$PWD" >> ${runs}; echo 'error: broken' >&2; exit 1`;
/** Logs that it started, then runs until it's stopped. */
const hangs = (runs: string) => `echo started >> ${runs}; sleep 60`;

const until = async (holds: () => boolean) => {
  for (const end = Date.now() + 20_000; !holds() && Date.now() < end; ) await Bun.sleep(10);
  expect(holds()).toBe(true);
};

test("a pass commits the owned files and records that the round changed something", async () => {
  const h = await handedIn({ checks: () => ["true"] });
  await h.write("notes.txt", "not owned\n");
  expect(await h.handIns.checkBuild(h.task, ["test -f src/a.ts"])).toEqual({ kind: "passed" });
  expect((await $`git show --name-only --format= HEAD`.cwd(h.repo).text()).trim()).toBe("src/a.ts");
  expect(await h.saved("round.json")).toEqual({ changed: true });
  expect(await h.saved("base-broken.json")).toEqual([]);
  // The next one changes nothing.
  const head = await h.head();
  expect(await h.handIns.checkBuild(h.task, [])).toEqual({ kind: "passed" });
  expect(await h.head()).toBe(head);
  expect(await h.saved("round.json")).toEqual({ changed: false });
});

test("a done check that passes on a rerun counts as passed", async () => {
  const h = await handedIn({ checks: (runs) => [`echo ran >> ${runs}; test $(wc -l < ${runs}) -ge 2`] });
  expect(await h.handIns.checkBuild(h.task, [])).toEqual({ kind: "passed" });
  expect(h.runs()).toHaveLength(2);
  expect(h.thread.join("\n")).toContain("It passed on a rerun, so it counts as passed. No fix round.");
  expect(h.fixes).toEqual([]);
  expect(await h.head()).not.toBe(h.base);
});

test("a done check that fails on the base too is noted, goes to a main-fix task and counts as passed", async () => {
  const h = await handedIn({ checks: (runs) => [fails(runs)] });
  expect(await h.handIns.checkBuild(h.task, [])).toEqual({ kind: "passed" });
  expect(h.runs()).toHaveLength(3);
  expect(h.runs().at(-1)).toBe("T1-base");
  expect(h.fixes).toHaveLength(1);
  expect(await h.saved("base-broken.json")).toEqual(h.fixes);
  expect(h.news.join("\n")).toContain("T2 fixes it. No fix round for it.");
  expect(await h.head()).not.toBe(h.base);
});

test("a done check that fails only on the branch is a failure, with what it printed", async () => {
  const h = await handedIn({ checks: () => ["echo 'error: a.ts'; test ! -f src/a.ts"] });
  expect(await h.handIns.checkBuild(h.task, [])).toMatchObject({
    kind: "failed",
    by: "checks",
    problems: expect.stringContaining("error: a.ts"),
  });
  expect(h.thread.join("\n")).toContain("It fails only on the task's branch");
  expect(h.task.failure).toMatchObject({ lines: ["error: a.ts"] });
  expect(await h.head()).toBe(h.base);
});

test("checked once, a failure counts as it is: no rerun, no run on the base and nothing said of either", async () => {
  const h = await handedIn({ checks: (runs) => [fails(runs)] });
  expect(await h.handIns.checkOnce(h.task, [])).toMatchObject({ kind: "failed", by: "checks", refused: [] });
  expect(h.runs()).toHaveLength(1);
  expect([h.thread, h.news, h.fixes]).toEqual([[], [], []]);
  expect(await h.head()).toBe(h.base);
});

for (const outcome of ["pass", "fail"] as const) {
  test(`a hand-in that no longer stands once its checks ${outcome} is neither noted nor committed`, async () => {
    const h = await handedIn({ checks: (runs) => [`echo ran >> ${runs}; ${outcome === "pass" ? "true" : "false"}`] });
    const ranWhenAsked: number[] = [];
    const stands = async () => {
      ranWhenAsked.push(h.runs().length);
      return false;
    };
    expect(await h.handIns.checkOnce(h.task, [], stands)).toEqual({ kind: "outdated" });
    expect(ranWhenAsked).toEqual([1]);
    expect(await h.head()).toBe(h.base);
    expect([await h.saved("base-broken.json"), await h.saved("round.json")]).toEqual([undefined, undefined]);
  });
}

const proofOf = (command: string) => ({ command, testFiles: ["src/*.test.ts"], exemptCommitTypes: [] });

test("a failed proof is told apart from failed checks, and its round is committed", async () => {
  // It passes on the base commit too, so it proves nothing.
  const h = await handedIn({ checks: () => ["true"], proof: proofOf("true {file}") });
  await h.write("src/a.test.ts", "test\n");
  expect(await h.handIns.checkOnce(h.task, [])).toMatchObject({
    kind: "failed",
    by: "proof",
    problems: expect.stringContaining("Red-green proof failed."),
  });
  expect(await h.head()).not.toBe(h.base);
  expect(await h.saved("proof.json")).toMatchObject({ status: "fail", head: await h.head() });
});

test("a failed result holds what the sandbox refused, and the next one holds none of it", async () => {
  onMachine("darwin", "installed", { reported: ["Sandbox: sh(1) deny(1) file-write-create /elsewhere/x"] });
  skipSandboxWaits(true);
  const h = await handedIn({ checks: () => ["false", "exit 1"] });
  h.world.sandboxed = true;
  expect(await h.handIns.checkOnce(h.task, [])).toMatchObject({
    kind: "failed",
    refused: ["a write to /elsewhere/x"],
  });
  h.world.sandboxed = false;
  expect(await h.handIns.checkOnce(h.task, [])).toMatchObject({ kind: "failed", refused: [] });
});

test("a handover during the checks puts the turn's record back, and is no result", async () => {
  const h = await handedIn({ checks: (runs) => [hangs(runs)] });
  const result = h.handIns.checkBuild(h.task, []);
  await until(() => h.runs().length === 1);
  void h.reload.handOver();
  await expect(result).rejects.toBeInstanceOf(Paused);
  expect(h.turn()).toEqual(TURN);
  expect(h.task.failure).toBeUndefined();
  expect(await h.saved("round.json")).toBeUndefined();
  expect(await h.head()).toBe(h.base);
});

test("a handover puts nothing back once another flow took over, or when the hand-in was forgotten", async () => {
  for (const forgets of [false, true]) {
    const h = await handedIn({ checks: (runs) => [hangs(runs)], stoodDown: !forgets });
    if (forgets) h.handIns.forget("T1");
    const result = h.handIns.checkOnce(h.task, []);
    await until(() => h.runs().length === 1);
    void h.reload.handOver();
    await expect(result).rejects.toBeInstanceOf(Paused);
    expect(h.turn()).toBeUndefined();
  }
});

test("a handover during the proof marks the round as stopped", async () => {
  const proof = proofOf("");
  const h = await handedIn({
    checks: (runs) => {
      proof.command = `${hangs(runs)} # {file}`;
      return ["true"];
    },
    proof,
  });
  await h.write("src/a.test.ts", "test\n");
  const result = h.handIns.checkBuild(h.task, []);
  await until(() => h.runs().length === 1);
  void h.reload.handOver();
  await expect(result).rejects.toBeInstanceOf(Paused);
  expect(await h.saved("round.json")).toEqual({ changed: true, stopped: true });
  expect(await h.saved("proof.json")).toBeUndefined();
  expect(h.turn()).toEqual(TURN);
});

test("one hand-in's checks, rerun and base run are one check set", async () => {
  const h = await handedIn({ checks: (runs) => [fails(runs), "true"] });
  let ended = 0;
  h.reload.onChecksEnded = () => ended++;
  await h.handIns.checkBuild(h.task, ["true"]);
  expect(ended).toBe(1);
  expect(h.reload.checking).toEqual([]);
});

/** Fails on its first run with this output, then passes. */
const flaky = (output: string) => (runs: string) => [
  `echo ran >> ${runs}; test $(wc -l < ${runs}) -ge 2 || { echo '${output}'; exit 1; }`,
];

test("a done check that passes on a rerun is recorded as a flake, with the failed run's output", async () => {
  const h = await handedIn({ checks: flaky("(fail) cart > adds an item [12.34ms]") });
  await h.handIns.checkBuild(h.task, []);
  expect(h.flakes()?.things).toMatchObject([
    {
      kind: "test",
      name: "cart > adds an item",
      timesFlaked: 1,
      orchestratorTold: false,
      latestFlakes: [
        {
          task: "T1",
          check: expect.stringContaining("wc -l"),
          output: expect.stringContaining("(fail) cart > adds an item [12.34ms]"),
        },
      ],
    },
  ]);
  expect(Date.parse(h.flakes()!.things[0]!.latestFlakes[0]!.at)).toBeGreaterThan(Date.now() - 60_000);
  expect(h.flakeNews).toEqual([]);
});

test("a failure the passing run prints too isn't what flaked", async () => {
  const h = await handedIn({
    checks: (runs) => [
      `echo ran >> ${runs}; echo '✗ known issue (5 ms)'; test $(wc -l < ${runs}) -ge 2 || { echo '✗ adds an item (5 ms)'; exit 1; }`,
    ],
  });
  await h.handIns.checkBuild(h.task, []);
  expect(h.flakes()?.things.map((t) => t.name)).toEqual(["adds an item"]);
});

test("a check that passes first time, or never passes, adds no flake", async () => {
  for (const check of ["true", "echo '(fail) a'; test ! -f src/a.ts", "echo '(fail) a'; exit 1"]) {
    const h = await handedIn({ checks: () => [check] });
    await h.handIns.checkBuild(h.task, []);
    expect(h.flakes()).toBeUndefined();
  }
});

test("a flake record that can't be read changes nothing about the hand-in, and is left as it was", async () => {
  const h = await handedIn({ checks: flaky("(fail) a") });
  const file = `${h.repo}/.orbit/state/flakes.json`;
  await Bun.write(file, "not json");
  expect(await h.handIns.checkBuild(h.task, [])).toEqual({ kind: "passed" });
  expect(h.thread.join("\n")).toContain("It passed on a rerun");
  expect(await Bun.file(file).text()).toBe("not json");
});

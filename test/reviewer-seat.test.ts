// One reviewer's seat: who judges for it, its tries, its limits, its fallback and your pick. The round with several reviewers is the engine's.
import { expect, test } from "bun:test";
import { UsageLimitError } from "../src/acp/limits.ts";
import { GuardError } from "../src/acp/session.ts";
import { FallbackFailed, saveLimitHit, type Outcome } from "../src/tasks/reviewer-seat.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { CODEX, HOUR, NOON, OPUS, SONNET, seatOn, Spent } from "./fixtures/reviewer-seat.ts";

const boom = () => new Error("boom"),
  bang = () => new Error("bang");
const limit = (says = "Individual quota reached. Resets in 3h.") => new UsageLimitError("claude", says);
const NO_TIME = "You've hit your limit";
const why = (o: Outcome) => ("error" in o ? (o.error as Error).message : o);
const ran = (s: ReturnType<typeof seatOn>) => s.asked.map((a) => a.ran);
const approved = { verdict: { reviewer: "claude/opus", verdict: "approve", risk: "low", summary: "ok", findings: [] } };

// The three results

test("a verdict: it's saved with the round and the commit it judged, and asking again doesn't ask the agent", async () => {
  const s = seatOn();
  s.store.patchState("T1", (x) => {
    x.seats = { "claude/opus": { agent: "claude" } };
  });
  expect(await s.verdict()).toEqual(approved as Outcome);
  expect(s.asked).toEqual([{ ran: "claude/opus", who: "reviewer claude/opus", attempt: 0, prompt: "THE DIFF" }]);
  expect(s.store.state("T1").review!.done).toEqual({ "claude/opus": approved.verdict } as never);
  expect(s.store.state("T1").seats!["claude/opus"]!.head).toBe("c1");
  expect(s.feed).toEqual(["Review by claude/opus", "Review by claude/opus: approve, low risk"]);
  expect(await s.verdict({}, true)).toEqual(approved as Outcome);
  expect(s.asked).toHaveLength(1);
});

test("wait until: with nobody free, it names the first agent due back and when", async () => {
  const s = seatOn({
    does: { "claude/opus": [limit()], codex: [new UsageLimitError("codex", "Quota reached. Resets in 1h.")] },
  });
  expect(await s.verdict()).toEqual({ wait: { agent: "codex", until: NOON + HOUR } });
  expect(s.seat().startsAt()).toBe(NOON + HOUR);
  expect(s.seat().waitsFor()).toEqual({ agent: "codex", until: NOON + HOUR });
  s.world.now = NOON + HOUR;
  expect([s.seat().startsAt(), s.seat().waitsFor()]).toEqual([undefined, undefined]);
});

test("can't be judged: two failed tries with no fallback, and the reason", async () => {
  const s = seatOn({ fallback: null, does: { "claude/opus": [boom(), { blocked: "no diff" }] } });
  expect(why(await s.verdict())).toBe(
    `Reviewer claude/opus failed twice, so the task wasn't judged. It reported it can't review: "no diff" Retry it. If its agent or model is wrong (the model may not exist), type /model in its thread to give it another.`,
  );
  expect(s.asked.map((a) => a.attempt)).toEqual([0, 1]);
  expect(s.started).toHaveLength(2);
  expect([s.world.open, s.feed.at(-1)]).toEqual([0, "Review by claude/opus: failed"]);
});

test("can't be judged: the reviewer and the fallback both failed, and both reasons", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), boom()], codex: [bang(), bang()] } });
  const end = await s.verdict();
  expect("error" in end && end.error).toBeInstanceOf(FallbackFailed);
  expect(why(end)).toBe(
    "Reviewer claude/opus and its fallback codex both failed, so the task wasn't judged.\n\n- claude/opus failed twice: boom\n- codex failed twice: bang\n\nA retry starts with claude/opus. If an agent or model is wrong (the model may not exist), type /model in its thread to give it another.",
  );
  expect(s.asked.map((a) => [a.ran, a.attempt])).toEqual([
    ["claude/opus", 0],
    ["claude/opus", 1],
    ["codex", 0],
    ["codex", 1],
  ]);
});

test("a limit with no time and no fallback can't be judged, with the limit as the reason", async () => {
  const s = seatOn({ fallback: null, does: { "claude/opus": [limit(NO_TIME)] } });
  expect(why(await s.verdict())).toBe(`Claude usage limit: ${NO_TIME}`);
  expect(s.store.limits()).toEqual({});
});

// The rules

test("a review handed over for a limit goes back once the reset has passed, in a new session", async () => {
  const s = seatOn({ does: { "claude/opus": [limit()] } });
  await s.verdict();
  expect(s.thread).toEqual(["Review by claude/opus: usage limit, handed to codex"]);
  await s.verdict({ head: "c2" });
  expect(s.asked.at(-1)).toMatchObject({ ran: "codex", who: "reviewer codex", prompt: "SINCE c1" });
  s.world.now += 3 * HOUR;
  await s.verdict({ head: "c3" });
  expect(ran(s)).toEqual(["claude/opus", "codex", "codex", "claude/opus"]);
  expect(s.asked.at(-1)!.prompt).toBe("THE DIFF");
  expect([s.world.open, await s.fallbackFile()]).toEqual([1, {}]);
});

for (const [cause, does] of [
  ["failed", [boom(), boom()]],
  ["guard", [{ start: new GuardError("no proof") }]],
] as const) {
  test(`a review handed over for ${cause} stays there past any reset, and waits only for the fallback's limit`, async () => {
    const s = seatOn({ does: { "claude/opus": [...does] } });
    s.store.saveLimit(OPUS, NOON - HOUR);
    await s.verdict();
    await s.verdict();
    expect(ran(s).slice(-2)).toEqual(["codex", "codex"]);
    expect(await s.fallbackFile()).toEqual({
      "claude/opus": { cause, error: cause === "guard" ? "no proof" : "boom" },
    });
    // The reviewer's own reset comes first, but says nothing about when it can review.
    s.store.saveLimit(OPUS, NOON + HOUR);
    s.store.saveLimit(CODEX, NOON + 2 * HOUR);
    expect(s.seat().waitsFor()).toEqual({ agent: "codex", until: NOON + 2 * HOUR });
    s.world.now = NOON + HOUR;
    expect(s.seat().startsAt()).toBe(NOON + 2 * HOUR);
  });
}

test("your forced retry tries the reviewer whatever is on record, twice and not for ever", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), boom()] } });
  s.store.saveLimit(OPUS, NOON + 3 * HOUR);
  s.store.saveLimit(CODEX, NOON + HOUR);
  expect(s.seat().waitsFor()).toEqual({ agent: "codex", until: NOON + HOUR });
  expect(s.seat().waitsFor(true)).toBeUndefined();
  expect(await s.verdict({ forced: true })).toEqual({ wait: { agent: "codex", until: NOON + HOUR } });
  expect(s.started).toEqual(["claude/opus", "claude/opus"]);
});

test("a forced retry that works ends the limit for every task", async () => {
  const s = seatOn();
  s.store.saveLimit(OPUS, NOON + HOUR);
  expect(await s.verdict({ forced: true })).toEqual(approved as Outcome);
  expect(s.store.limits()).toEqual({ "claude/opus": NOON });
});

test("a pick during the fallback's turn leaves the fallback for good: its failures aren't handed over again, until a verdict is in", async () => {
  const s = seatOn({
    does: {
      "claude/opus": [boom(), boom()],
      codex: [
        async () => {
          await s.pick(SONNET);
          return bang();
        },
      ],
      "claude/sonnet": [
        bang(),
        async () => {
          left = await s.fallbackFile();
          return "changes" as const;
        },
      ],
    },
  });
  let left: unknown;
  expect(await s.verdict()).toMatchObject({ verdict: { reviewer: "claude/opus", verdict: "changes" } });
  expect(ran(s)).toEqual(["claude/opus", "claude/opus", "codex", "claude/sonnet", "claude/sonnet"]);
  // It outlived both of the pick's sessions, and the verdict ended it.
  expect(left).toEqual({ "claude/opus": { cause: "failed", error: "boom", left: true } });
  expect(await s.fallbackFile()).toEqual({});
  expect(s.thread).toHaveLength(1);
});

test("a pick that left the fallback fails twice: the review can't be judged, and isn't handed over again", async () => {
  const s = seatOn({
    does: {
      "claude/opus": [boom(), boom()],
      codex: [
        async () => {
          await s.pick(SONNET);
          return bang();
        },
      ],
      "claude/sonnet": [bang(), bang()],
    },
  });
  expect(why(await s.verdict())).toStartWith("Reviewer claude/opus failed twice, so the task wasn't judged. bang");
  expect(s.thread).toHaveLength(1);
});

test("a pick that left the fallback and hits its limit does go to the fallback", async () => {
  const s = seatOn({
    does: {
      "claude/opus": [boom(), boom()],
      codex: [
        async () => {
          await s.pick(SONNET);
          return bang();
        },
      ],
      "claude/sonnet": [limit()],
    },
  });
  expect(await s.verdict()).toEqual(approved as Outcome);
  expect(ran(s).slice(-2)).toEqual(["claude/sonnet", "codex"]);
  expect(s.thread.at(-1)).toBe("Review by claude/opus: usage limit, handed to codex");
});

test("a limit isn't one of the tries: with no fallback, the pick that takes over still has only the try that was left", async () => {
  const s = seatOn({
    fallback: null,
    does: {
      "claude/opus": [
        boom(),
        async () => {
          await s.pick(SONNET);
          return limit();
        },
      ],
      "claude/sonnet": [bang()],
    },
  });
  expect(why(await s.verdict())).toStartWith("Reviewer claude/opus failed twice");
  expect(s.asked.map((a) => [a.ran, a.attempt])).toEqual([
    ["claude/opus", 0],
    ["claude/opus", 1],
    ["claude/sonnet", 1],
  ]);
});

test("a limit isn't one of the tries: after a failed one, the fallback still gets two", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), limit()], codex: [bang(), "approve"] } });
  expect(await s.verdict()).toEqual(approved as Outcome);
  expect(s.asked.map((a) => [a.ran, a.attempt])).toEqual([
    ["claude/opus", 0],
    ["claude/opus", 1],
    ["codex", 0],
    ["codex", 1],
  ]);
  expect(await s.fallbackFile()).toMatchObject({ "claude/opus": { cause: "limit" } });
});

for (const stop of ["halt or drop", "quit", "reload", "spent budget"] as const)
  for (const [when, last] of [
    ["second try", boom],
    ["usage limit", limit],
  ] as const) {
    test(`a ${stop} during a ${when} throws, and hands nothing over`, async () => {
      const s = seatOn({
        does: {
          "claude/opus": [
            ...(last === boom ? [boom()] : []),
            () => {
              if (stop === "halt or drop") s.world.stopped = true;
              else if (stop === "quit") s.reload.close();
              else if (stop === "reload") void s.reload.drain();
              else s.world.spent = true;
              return last();
            },
          ],
        },
      });
      const error = await s.verdict().then(
        () => undefined,
        (e) => e,
      );
      expect(error).toBeInstanceOf(Error);
      if (stop === "spent budget") expect(error).toBeInstanceOf(Spent);
      if (stop === "reload") expect(s.reload.paused(error)).toBe(true);
      expect(s.thread).toEqual([]);
      expect(await s.fallbackFile()).toEqual({});
      expect(s.started).not.toContain("codex");
    });
  }

test("a handover to the next Orbit leaves the session open", async () => {
  const s = seatOn({
    does: {
      "claude/opus": [
        () => {
          void s.reload.handOver();
          try {
            s.reload.stopIfDraining();
          } catch (e) {
            return e as Error;
          }
          return "approve";
        },
      ],
    },
  });
  await expect(s.verdict()).rejects.toThrow("Orbit is reloading");
  expect(s.world.open).toBe(1);
});

for (const [when, step] of [
  [
    "a turn fails",
    (pick: () => Promise<unknown>) => async () => {
      await pick();
      return boom();
    },
  ],
  [
    "a session start fails",
    (pick: () => Promise<unknown>) => ({
      start: async () => {
        await pick();
        throw boom();
      },
    }),
  ],
  [
    "a guard check fails",
    (pick: () => Promise<unknown>) => ({
      start: async () => {
        await pick();
        throw new GuardError("no proof");
      },
    }),
  ],
] as const) {
  test(`a pick made while ${when} goes before the fallback, with its own two tries`, async () => {
    const s = seatOn({
      does: { "claude/opus": [boom(), step(() => s.pick(SONNET))], "claude/sonnet": [bang(), "approve"] },
    });
    expect(await s.verdict()).toEqual(approved as Outcome);
    expect(s.started).toEqual(["claude/opus", "claude/opus", "claude/sonnet", "claude/sonnet"]);
    expect(s.asked.slice(-2).map((a) => a.attempt)).toEqual([0, 1]);
    expect(s.thread).toEqual([]);
  });
}

test("a pick made while a session starts well closes it with no prompt, and uses no try", async () => {
  const s = seatOn({ does: { "claude/opus": [{ start: () => s.pick(SONNET) }] } });
  expect(await s.verdict()).toEqual(approved as Outcome);
  expect(s.asked.map((a) => [a.ran, a.attempt])).toEqual([["claude/sonnet", 0]]);
  expect([s.started, s.world.open]).toEqual([["claude/opus", "claude/sonnet"], 1]);
});

for (const fallback of [true, false])
  test(`a failed guard check never prompts the session, ${fallback ? "and hands over at once" : "and with no fallback the review can't be judged"}`, async () => {
    const s = seatOn({
      ...(fallback ? {} : { fallback: null }),
      does: { "claude/opus": [{ start: new GuardError("no proof") }] },
    });
    const end = await s.verdict();
    expect(ran(s)).not.toContain("claude/opus");
    expect(s.started).toEqual(fallback ? ["claude/opus", "codex"] : ["claude/opus"]);
    if (fallback) expect(s.thread).toEqual(["Review by claude/opus: guard check failed, handed to codex: no proof"]);
    else expect(why(end)).toBe("no proof");
  });

test("an outside error as a session starts is the engine's to wait out, then goes to the fallback", async () => {
  const s = seatOn({
    does: {
      "claude/opus": [{ start: new Error("fetch failed") }, { start: new Error("fetch failed") }],
      codex: [{ start: new Error("fetch failed") }],
    },
  });
  s.world.retriesLeft = true;
  expect(why(await s.verdict())).toBe("fetch failed");
  expect(s.thread).toEqual([]);
  s.world.retriesLeft = false;
  expect(why(await s.verdict())).toContain(
    "- claude/opus failed twice: fetch failed\n- codex couldn't start: fetch failed",
  );
  expect(s.started).toEqual(["claude/opus", "claude/opus", "codex"]);
});

// What the picker asks

test("the picker's answers: what it runs, what waits, and a pick that leaves the fallback", async () => {
  const s = seatOn({ does: { "claude/opus": [limit()] } });
  expect([s.seat().runs(), s.seat().waiting()]).toEqual([OPUS, undefined]);
  await s.pick(SONNET);
  // Nothing has run, so the pick is what will.
  expect([s.seat().runs(), s.seat().waiting()]).toEqual([SONNET, undefined]);
  await s.pick(OPUS);
  await s.verdict();
  expect([s.seat().runs(), s.seat().waiting()]).toMatchObject([CODEX, undefined]);
  // The round is over, so the handover goes with nothing left behind.
  await s.pick(SONNET);
  expect(s.seat().waiting()).toEqual(SONNET);
  expect(await s.fallbackFile()).toEqual({});
});

test("a pick while the review waits to be retried keeps the one handover it's had", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), boom()] } });
  await s.verdict();
  await s.pick(SONNET, true);
  expect(await s.fallbackFile()).toEqual({ "claude/opus": { cause: "failed", error: "boom", left: true } });
  // It isn't on the fallback, so its own limit is what it waits for.
  s.store.saveLimit(SONNET, NOON + HOUR);
  s.store.saveLimit(CODEX, NOON + 2 * HOUR);
  expect(s.seat().waitsFor()).toEqual({ agent: "claude", until: NOON + HOUR });
});

test("a session that switched to the pick is saved as running it, and nothing waits", async () => {
  const s = seatOn();
  await s.verdict();
  await s.seat().take(SONNET, { retrying: false, now: { live: true, running: { stage: "review", ...SONNET } } });
  expect(s.store.models("T1")).toEqual({
    picks: { "review claude/opus": SONNET },
    running: { "claude/opus": { stage: "review", ...SONNET } },
    ran: { review: ["claude/sonnet"] },
  });
  expect(s.seat().waiting()).toBeUndefined();
  await s.verdict({ head: "c2" });
  expect(s.asked.at(-1)!.prompt).toBe("SINCE c1");
  expect(s.started).toHaveLength(1);
});

// Reload, restart, block and finish

for (const [form, file] of [
  ["", { "claude/opus": { cause: "failed", error: "boom" } }],
  [" saved as an older Orbit's list", ["claude/opus"]],
] as const) {
  test(`a reload restores the fallback${form}, and its turn keeps the try it was on`, async () => {
    const s = seatOn({ does: { codex: [bang()] } });
    await s.store.write("T1", "fallback.json", JSON.stringify(file));
    s.store.patchState("T1", (x) => {
      x.review = { head: "c1", done: {} };
    });
    s.runs(CODEX);
    s.anew();
    await s.seats.restore("T1");
    s.seats.rejoin("T1", s.name, s.session(CODEX, { attempt: 1, unsent: false }));
    expect(s.seats.open()).toEqual(["T1"]);
    expect(why(await s.verdict({}, true))).toContain("codex failed twice: bang");
    expect(s.asked).toMatchObject([{ ran: "codex", who: "reviewer codex", attempt: 1 }]);
    expect(s.started).toEqual([]);
  });
}

test("a reload keeps the commit a session last judged, so its next prompt has only what changed", async () => {
  const s = seatOn();
  s.runs(OPUS);
  s.seats.rejoin("T1", s.name, s.session(OPUS), "c0");
  await s.verdict();
  expect(s.asked[0]!.prompt).toBe("SINCE c0");
  await s.verdict({ promptSince: async () => undefined });
  expect(s.asked[1]!.prompt).toBe("THE DIFF");
});

test("a restart puts the reviewer back on its own agent, on disk too, and a task with no handover gets no file", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), boom()] } });
  await s.seats.startAgain("T1");
  expect(await s.store.read("T1", "fallback.json")).toBeUndefined();
  await s.verdict();
  s.anew();
  await s.seats.startAgain("T1");
  expect(await s.fallbackFile()).toEqual({});
  await s.verdict();
  expect(ran(s).at(-1)).toBe("claude/opus");
});

test("a block leaves the fallback and closes its session, and a finish or rebase only closes it", async () => {
  const s = seatOn({ does: { "claude/opus": [boom(), boom()] } });
  await s.verdict();
  s.seats.close("T1");
  expect([s.world.open, s.seats.open()]).toEqual([0, []]);
  expect(await s.fallbackFile()).toMatchObject({ "claude/opus": { cause: "failed" } });
  await s.verdict();
  // Closed, so the fallback judges the whole change again.
  expect(s.asked.at(-1)).toMatchObject({ ran: "codex", prompt: "THE DIFF" });
  await s.seats.leaveFallback("T1");
  expect([s.world.open, await s.fallbackFile()]).toEqual([0, {}]);
  await s.verdict();
  expect(ran(s).at(-1)).toBe("claude/opus");
});

test("two seats that hand over at once are both saved, however slow the first write is", async () => {
  const bothAsked = Promise.withResolvers<void>(),
    first = Promise.withResolvers<void>(),
    second = Promise.withResolvers<void>();
  let asked = 0;
  const hitsLimit = (turn: Promise<void>) => async () => {
    if (++asked === 2) bothAsked.resolve();
    await turn;
    return limit();
  };
  const s = seatOn({
    does: { "claude/opus": [hitsLimit(first.promise)], "claude/sonnet": [hitsLimit(second.promise)] },
  });
  // Holds back the first write that has a handover in it, and keeps the writes made after it.
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const write = s.store.write.bind(s.store),
    later: Promise<void>[] = [];
  let holding = false;
  s.store.write = (id, file, text) => {
    if (holding) {
      const w = write(id, file, text);
      later.push(w);
      return w;
    }
    if (text === "{}") return write(id, file, text);
    holding = true;
    held.resolve();
    return release.promise.then(() => write(id, file, text));
  };
  const one = s.verdict(),
    two = s.verdict({}, true, SONNET);
  await bothAsked.promise;
  first.resolve();
  await held.promise;
  const said = Promise.withResolvers<void>();
  s.world.said = said.resolve;
  second.resolve();
  await said.promise;
  // A save that didn't wait its turn is on disk before the held one lands.
  await Promise.all(later);
  release.resolve();
  await Promise.all([one, two]);
  expect(Object.keys(await s.fallbackFile())).toEqual(["claude/opus", "claude/sonnet"]);
});

test("a limit's reset time is what its message says, at least the gap from now, and no time forgets the last one", () => {
  const s = seatOn(),
    store: Pick<TaskStore, "saveLimit"> = s.store;
  const hit = (says: string, gap?: number) => saveLimitHit(store, "T1", OPUS, says, { now: NOON, gap });
  expect(hit("Quota reached. Resets in 3h.")).toBe(NOON + 3 * HOUR);
  expect(hit("Quota reached. Resets in 5s.")).toBe(NOON + 60_000);
  expect(hit("Quota reached. Resets in 5s.", 0)).toBe(NOON + 5000);
  expect(s.store.limits()).toEqual({ "claude/opus": NOON + 5000 });
  expect(hit(NO_TIME)).toBeUndefined();
  expect(s.store.limits()).toEqual({});
});

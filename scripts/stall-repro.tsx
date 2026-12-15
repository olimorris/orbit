/**
 * Repro for typing lag (T203). Not a test: `bun scripts/stall-repro.tsx [seconds]`. A long thread is open, several agents
 * stream into their feeds and the chat while keys are typed. Event-loop stalls go to a log, which this then summarises.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import { coalesce } from "../src/tui/coalesce.ts";
import { createModel } from "../src/tui/model.ts";
import { flushLog, initLog, stopLog, timed, watchStalls } from "../src/log.ts";

const seconds = Number(process.argv[2] ?? 8);
const dir = mkdtempSync(join(tmpdir(), "orbit-stall-"));
const file = join(dir, "log.jsonl");
const model = createModel({ quiet: false });
loadHeavyDemo(model);
const md = (i: number) => `## Round ${i}\n\n` + "A long paragraph of words that wraps over a few lines of the thread, with `code` and **bold** text. ".repeat(4) + "\n\n- first point about src/tui/thread.tsx\n- second point\n- third point\n\n```ts\nconst x = " + i + ";\nfor (const y of z) console.log(y);\n```\n";
for (let i = 0; i < Number(process.env.ITEMS ?? 300); i++) model.addThread("T2", i % 3 ? { kind: "say", from: i % 2 ? "you" : "orchestrator", text: md(i) } : { kind: "result", stage: "build", role: "implement", at: Date.now() + i, text: md(i) });
model.openThread("T2");
const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />, { width: 140, height: 40 });
await t.renderOnce();
initLog(dir, {}, file);
const stop = watchStalls();
const ids = ["T2", "T3", "T4", "T5", "T6"];
const end = Date.now() + seconds * 1000;
let n = 0;
// COALESCE=1 groups chunks as runtime.ts does now.
const chunks = coalesce();
const batch = !!process.env.COALESCE;
const put = (key: string, text: string, apply: (text: string) => void) => (batch ? chunks.add(key, text, apply) : apply(text));
// Streams like the real agents: a chunk per task every 30ms, a tool call now and then, and a render every 33ms.
const stream = setInterval(() => {
  for (const id of ids) {
    put("feed" + id, "streamed words from the agent ", (text) => timed("feed", () => model.feed(id, { kind: "text", text })));
    if (n % 20 === 0) timed("feed tool", () => model.feed(id, { kind: "tool", id: id + n, title: "Read src/file" + n + ".ts", status: "completed" }));
  }
  put("thread", "more reply text ", (text) => timed("threadStream", () => model.threadStream("T2", text)));
  put("chat", "chat text ", (text) => timed("chat stream", () => model.stream(text)));
  n++;
}, 30);
let worst = 0, renders = 0;
const render = setInterval(() => { const s0 = performance.now(); void timed("render", () => t.renderOnce()).then(() => { worst = Math.max(worst, performance.now() - s0); renders++; }); }, 33);
const typing = setInterval(() => t.mockInput.typeText("x"), 40);
await Bun.sleep(seconds * 1000);
clearInterval(stream); clearInterval(render); clearInterval(typing); stop();
flushLog();
await Bun.sleep(100);
const stalls = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event === "stall");
const ms = stalls.map((s) => s.ms as number).sort((a, b) => a - b);
console.log(JSON.stringify({ renders, worstRenderMs: Math.round(worst), seconds, stalls: ms.length, max: ms.at(-1) ?? 0, median: ms[Math.floor(ms.length / 2)] ?? 0, total: ms.reduce((a, b) => a + b, 0), during: Object.fromEntries([...new Set(stalls.map((s) => s.during ?? "?"))].map((k) => [k, stalls.filter((s) => (s.during ?? "?") === k).length])) }));
console.error(t.captureCharFrame());
stopLog();
t.renderer.destroy();
process.exit(0);

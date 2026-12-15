#!/usr/bin/env bun
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drive } from "./drive.ts";
import { CAPS } from "./env.ts";
import { observe } from "./observe.ts";
import { PROFILES, profileNames } from "./profiles.ts";

/** Where each run's JSON goes. */
const RESULTS = resolve(import.meta.dir, "../../docs/research/fidelity/results");

const arg = Bun.argv[2];
if (!arg || arg === "--help" || arg === "-h") {
  console.log(`Usage: bun scripts/fidelity/run.ts <profile|all>\nProfiles: ${profileNames().join(", ")}\nA run takes up to ${CAPS.timeoutMin} minutes on live Claude and writes docs/research/fidelity/results/<profile>.json.`);
  process.exit(arg ? 0 : 1);
}
// `observe <profile>` rebuilds a JSON from a finished run folder in $TMPDIR, without a new run.
if (arg === "observe") {
  const p = PROFILES.find((x) => x.name === Bun.argv[3]);
  if (!p) { console.error(`Usage: bun scripts/fidelity/run.ts observe <profile>`); process.exit(1); }
  const driven = JSON.parse(await readFile(join(tmpdir(), `f-${p.name}`, "driven.json"), "utf8"));
  await writeFile(join(RESULTS, `${p.name}.json`), JSON.stringify(await observe(driven, p), null, 2) + "\n");
  process.exit(0);
}
const chosen = arg === "all" ? PROFILES : PROFILES.filter((p) => p.name === arg);
if (!chosen.length) { console.error(`No profile "${arg}". Profiles: ${profileNames().join(", ")}, or all.`); process.exit(1); }

await mkdir(RESULTS, { recursive: true });
let failed = 0;
for (const p of chosen) {
  console.log(`== ${p.name}: ${p.tests}`);
  try {
    const driven = await drive(p);
    await writeFile(join(driven.dir, "driven.json"), JSON.stringify(driven));
    const json = await observe(driven, p);
    await writeFile(join(RESULTS, `${p.name}.json`), JSON.stringify(json, null, 2) + "\n");
    console.log(`   ${driven.end.state} in ${driven.seconds}s, ${json.findings.length} findings, run folder ${driven.dir}`);
  } catch (e) {
    failed++;
    console.error(`   ${p.name} failed: ${e instanceof Error ? e.message : e}`);
  }
}
process.exit(failed ? 1 : 0);

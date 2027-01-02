import type { AgentEntry } from "../contract.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { gemini } from "./gemini.ts";

/** The agents Orbit ships, by the name the config uses. */
export const shippedEntries = { claude, codex, gemini, antigravity } satisfies Record<string, AgentEntry>;

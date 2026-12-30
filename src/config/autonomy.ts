import { defaultMerge, type MergeConfig } from "../merge/gate.ts";

/** How involved you are (ADR 0024). The level fills every switch you left unset. A switch you write wins. */
export const autonomyLevels = ["hands-on", "balanced", "hands-off"] as const;
export type Autonomy = (typeof autonomyLevels)[number];

/** What happens when a stage passes. delegate is for spec only: the orchestrator may approve it for you. */
export type Advance = "auto" | "approve" | "delegate";

export type Level = {
  advance: { spec: Advance; report: Advance; build: Advance; review: Advance };
  merge: MergeConfig;
  foundIssues: "ask" | "roadmap" | "task";
  reviewNits: "ignore" | "roadmap" | "task";
  alsoEditable: string[];
};

/** Test files in common layouts (ADR 0031). No commas or braces: the edit hook gets the list joined with commas. */
export const testGlobs = [
  "test/**",
  "tests/**",
  "spec/**",
  "specs/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*_spec.*",
  "**/test_*.*",
];

/** ADR 0024's table. balanced is the defaults, every one. */
export const autonomyTable: Record<Autonomy, Level> = {
  "hands-on": {
    advance: { spec: "approve", report: "approve", build: "approve", review: "auto" },
    merge: defaultMerge,
    foundIssues: "ask",
    reviewNits: "roadmap",
    alsoEditable: testGlobs,
  },
  balanced: {
    advance: { spec: "approve", report: "auto", build: "auto", review: "auto" },
    merge: defaultMerge,
    foundIssues: "roadmap",
    reviewNits: "roadmap",
    alsoEditable: testGlobs,
  },
  "hands-off": {
    advance: { spec: "delegate", report: "auto", build: "auto", review: "auto" },
    merge: { ...defaultMerge, maxRisk: "low", protect: [".github/**", ".orbit/**"], maxLines: 400, maxFiles: 15 },
    foundIssues: "task",
    reviewNits: "roadmap",
    alsoEditable: [...testGlobs, "README.md"],
  },
};

export const isAutonomy = (raw: unknown): raw is Autonomy => autonomyLevels.includes(raw as Autonomy);

/**
 * The level from the two config files, the personal one winning. Unset in both, balanced. A bad value counts as balanced
 * here: checkConfig reports it, and Orbit refuses to launch.
 */
export function autonomyOf(team: { autonomy?: unknown }, mine: { autonomy?: unknown }): Autonomy {
  const raw = mine.autonomy ?? team.autonomy;
  return isAutonomy(raw) ? raw : "balanced";
}

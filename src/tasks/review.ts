/** Every review stage's latest verdicts, in stage order. The merge stage, the held PR and the summary read it. */
export const VERDICTS = "review.json";
/** One review stage's own record, by its name. */
export const stageFile = (name: string) => `verdicts-${name}.json`;
/** A review stage's latest verdicts, how often it has judged the task, and why it leaves the PR held. */
export type StageReview = { verdicts: Verdict[]; reviews?: number; held?: string };

export async function latestVerdicts(store: { read(id: string, name: string): Promise<string | undefined> }, id: string): Promise<Verdict[]> {
  return JSON.parse((await store.read(id, VERDICTS)) ?? "[]");
}

export type Verdict = { reviewer: string; verdict: "approve" | "changes"; risk: "low" | "medium" | "high"; summary: string; findings: string[] };

/** Cuts text to n characters, with an ellipsis. */
export const trim = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Each reviewer's verdict, risk, summary and findings, trimmed, for the orchestrator to read. */
export function verdictText(verdicts: Verdict[]): string {
  return verdicts.map((v) => [`- ${v.reviewer}: ${v.verdict}, ${v.risk} risk. ${trim(v.summary, 300)}`, ...v.findings.slice(0, 8).map((f) => "  - " + trim(f, 300)), ...(v.findings.length > 8 ? [`  - and ${v.findings.length - 8} more`] : [])].join("\n")).join("\n");
}

/** What a reviewer is told about the done checks. Review only starts once every one has passed. */
export function checksText(checks: string[]): string {
  return checks.length
    ? `Ratchet ran these before review, and they passed:\n${checks.map((c) => "- " + c).join("\n")}`
    : "No checks ran before review: the definition of done lists none.";
}

const rank = { low: 0, medium: 1, high: 2 } as const;
/** A task passes when every reviewer approves. Its risk is the highest any reviewer gave. */
export function combine(verdicts: Verdict[]) {
  const pass = verdicts.length > 0 && verdicts.every((v) => v.verdict === "approve");
  const risk = verdicts.reduce<Verdict["risk"]>((r, v) => (rank[v.risk] > rank[r] ? v.risk : r), "low");
  return { pass, risk };
}

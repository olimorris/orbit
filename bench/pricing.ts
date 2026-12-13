import { BENCH } from "./config.ts";

/** Tokens of one run, split the way the price table splits them. */
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Dollars per million tokens. */
export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * The pinned price table, in dollars per million tokens. Both arms are priced from it, so a price change never makes
 * one arm look cheaper. Cache reads have their own price. Update it by hand, and note the date: a run's dollars are
 * only comparable with runs priced from the same table.
 *
 * Pinned 2026-12-13 from Anthropic's published API prices (Opus 5.5, Sonnet 5.5, Haiku 5.5). Cache reads are 0.05x
 * input (Haiku's is assumed to match). Cache writes use the one rate Ratchet's token events can carry: they don't say how long the cache lives, so
 * both arms are priced at the 5-minute rate (1.25x input), never the 1-hour rate (2x) that Claude Code's own cost
 * figure uses. Dollars here are therefore a little below Claude's own `total_cost_usd`, for both arms alike.
 */
export const PRICES: Record<string, Price> = {
  opus: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  sonnet: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  haiku: { input: 0.1, output: 0.5, cacheRead: 0.005, cacheWrite: 0.125 },
};

export const emptyTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const addTokens = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
export const totalTokens = (t: Tokens) => t.input + t.output + t.cacheRead + t.cacheWrite;

/** The price row for a model alias or a full model id ("claude-opus-4-8" finds "opus"). Throws on one the table doesn't know. */
export function priceOf(model: string): Price {
  const key = Object.keys(PRICES).find((k) => model === k || model.toLowerCase().includes(k));
  if (!key) throw new Error(`No price for model "${model}". Add it to PRICES in bench/pricing.ts.`);
  return PRICES[key]!;
}

/** Dollars for these tokens. Input, output, cache reads and cache writes each have their own price. */
export function dollars(t: Tokens, model: string = BENCH.model): number {
  const p = priceOf(model);
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1e6;
}

/**
 * The token cap that matches a dollar cap. Ratchet's budget.task counts input, cache writes and output, never cache
 * reads (src/tasks/store.ts counted). So the dollar cap becomes tokens at the cheapest counted rate, the input price.
 * That is generous to Ratchet: it never cuts it off sooner than the claude arm's dollar cap would cut Claude off.
 */
export function tokenCap(usd: number, model: string = BENCH.model): number {
  return Math.floor((usd * 1e6) / priceOf(model).input);
}

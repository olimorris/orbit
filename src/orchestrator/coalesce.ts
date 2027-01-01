/**
 * Joins streamed text chunks into fewer model updates, but only while updates are slow. Every update to a chat or a
 * thread re-runs what reads it, and a long thread makes each one block the event loop for tens of ms (docs/findings.md,
 * "Typing lag"). A chunk is applied at once. If that took over `slow` ms, the chunks that follow wait `ms` and go
 * together. Order is kept: callers flush before anything that isn't a text chunk.
 */
export function coalesce(ms = 50, slow = 8) {
  const pending = new Map<string, { text: string; apply: (text: string) => void }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let holdUntil = 0;
  /** Applies in order, and starts holding when it was slow. */
  const run = (all: { text: string; apply: (text: string) => void }[]) => {
    const t0 = performance.now();
    for (const p of all) p.apply(p.text);
    const end = performance.now();
    if (end - t0 >= slow) holdUntil = end + ms;
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const all = [...pending.values()];
    pending.clear();
    run(all);
  };
  return {
    /** Applies the chunk now, or holds it with the others for `key` while updates are slow. Held chunks keep the order their keys arrived in. */
    add(key: string, text: string, apply: (text: string) => void) {
      if (!pending.size && performance.now() >= holdUntil) return run([{ text, apply }]);
      const had = pending.get(key);
      if (had) had.text += text;
      else pending.set(key, { text, apply });
      timer ??= setTimeout(flush, Math.max(0, holdUntil - performance.now()));
    },
    flush,
  };
}

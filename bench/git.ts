/** Runs a command and returns what it printed. Never throws on a non-zero exit: look at `code`. */
export async function run(cmd: string[], cwd: string, opts: { env?: Record<string, string | undefined>; timeoutMs?: number; stdin?: string } = {}) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]), env: { ...process.env, ...opts.env } as Record<string, string> });
  const timer = opts.timeoutMs ? setTimeout(() => p.kill(), opts.timeoutMs) : undefined;
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { out, err, code };
}

/** Runs git and throws, with git's own message, on failure. Returns trimmed stdout. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await run(["git", ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim();
}

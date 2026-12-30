/** Runs a shell command for the chat's ! and returns what it printed, stdout and stderr together. */
export async function runShell(command: string, cwd = process.cwd()): Promise<{ output: string; code: number }> {
  try {
    const p = Bun.spawn(["sh", "-c", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { output: out + err, code };
  } catch (e) {
    return { output: String(e), code: 127 };
  }
}

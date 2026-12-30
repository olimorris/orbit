/** Opens a URL in the user's browser. The opener has no tie to the TUI's terminal, and a failure is ignored. */
export function openInBrowser(url: string): void {
  try {
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    }).unref();
  } catch {}
}

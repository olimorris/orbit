import { createCliRenderer, createClipboard, createHostClipboard, createRendererClipboardAdapter } from "@opentui/core";
import { render } from "@opentui/solid";
import { createEffect, createRoot } from "solid-js";
import { runShell } from "./shell.ts";
import { App } from "./app.tsx";
import { beingWorked } from "./panel.tsx";
import { programStatus, statusReporter } from "./status.ts";
import { startRuntime } from "../runtime.ts";
import { log } from "../log.ts";

export async function run(opts: { cwd: string; demo: boolean }) {
  const rt = await startRuntime(opts);
  const { model } = rt;

  // Ratchet owns shutdown, so Ctrl+C, closing the tab and kill all stop its agents and server too.
  const renderer = await createCliRenderer({ exitOnCtrlC: false, exitSignals: [] });
  const clipboard = createClipboard({ host: createHostClipboard(), terminal: createRendererClipboardAdapter(renderer) });
  // Tell the terminal what Ratchet is doing (OSC 7501), only when it changes. OpenTUI writes it through its own output.
  const report = statusReporter((s) => { log("tui", "program_status", { ...s }); renderer.setProgramStatus(s); });
  createRoot(() => createEffect(() => report(programStatus({
    busy: model.state.busy, working: model.state.tasks.filter(beingWorked).length, waiting: model.waiting().length,
  }))));
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    rt.stop();
    await clipboard.dispose().catch(() => {});
    try { renderer.setProgramStatus({ state: "clear" }); } catch {}
    renderer.destroy();
    // Wait for the terminal reset to reach the terminal, so it isn't left in raw mode with the mouse on.
    await renderer.closed.catch(() => {});
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) process.on(sig, () => void quit());

  await render(() => (
    <App
      model={model}
      onQuit={() => void quit()}
      agent={rt.orchestratorName}
      // The host clipboard when Ratchet runs on your machine, the terminal's (OSC 52) over SSH.
      onCopy={(text) => void clipboard.writeText(text, { destination: "best-available" }).catch(() => {})}
      onShell={(command) => runShell(command, opts.cwd)}
      onDecide={(id, choice) => void rt.userDecide(id, choice)}
      agentFor={rt.agentFor}
      onReply={(taskId, text) => void rt.userReply(taskId, text)}
      onSubmit={(text) => void rt.say(text)}
    />
  ), renderer);
}

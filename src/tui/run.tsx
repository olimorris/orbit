import {
  CliRenderEvents,
  createCliRenderer,
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  type CliRenderer,
} from "@opentui/core";
import { render } from "@opentui/solid";
import { createEffect, createRoot } from "solid-js";
import { runShell } from "./input/shell.ts";
import { App } from "./app.tsx";
import { filePrompts } from "./input/past-prompts.ts";
import { fileColours } from "./theme.ts";
import { fileRail } from "./rail-choice.ts";
import { programStatus, statusReporter } from "./status.ts";
import { startRuntime, type Runtime } from "../runtime.ts";
import { log, logError } from "../log.ts";
import { logStep, showWhileSlow } from "../starting.ts";
import { autonomyOf } from "../config/autonomy.ts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createNotifier } from "./notify.ts";
import { createEditor, terminalWrites } from "./editor.ts";
import {
  UnknownAgentError,
  editorCommand,
  loadWorkflow,
  tuiDownloadParsers,
  tuiIcons,
  tuiKeys,
  tuiNotify,
  tuiThreads,
} from "../config/load.ts";
import { setFallbackLifecycle } from "./stages.ts";
import { setIcons } from "./icons.ts";
import { setKeys } from "./keys.ts";
import { setParsers } from "./diff.tsx";
import { createParsers } from "./parsers.ts";
import { holdPicture, keptScreen, pictureOf, saveView, takeView, type Picture, type Place } from "./handover.ts";
import { reloadGate, saveDraft, takeDraft, type Draft } from "./input/draft.ts";
import { RELOAD_EXIT, RESTART_EXIT } from "../reload.ts";
import { writeTerminal } from "../supervisor/screen.ts";
import type { SupervisorClient } from "../supervisor/client.ts";
import type { DemoState } from "./demo.ts";
import { haltCommand } from "../commands/halt.ts";
import { summary } from "../commands/summary.ts";

/** How long after a failed frame Orbit draws again, in ms. It doubles on each failure in a row, up to the cap. */
const REDRAW_MS = 100;
const REDRAW_CAP_MS = 5000;

/**
 * A frame that can't be drawn is logged and drawn again a little later, and the last good frame stays up. Listening is
 * what stops OpenTUI opening its console over the chat. It doesn't always draw again by itself, so Orbit asks. While a
 * redraw is waiting, more frames can fail (a spinner asks for them too). Each different message is logged once in that wait.
 */
export function handleRenderErrors(renderer: Pick<CliRenderer, "on" | "requestRender">) {
  let wait = REDRAW_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The messages logged since the last redraw. */
  const logged = new Set<string>();
  renderer.on(CliRenderEvents.RENDER_ERROR, ({ error }: { error: Error }) => {
    if (!logged.has(error.message)) {
      logged.add(error.message);
      logError("tui", "render", error);
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      logged.clear();
      renderer.requestRender();
    }, wait);
    timer.unref?.();
    wait = Math.min(wait * 2, REDRAW_CAP_MS);
  });
  // Drawn again, so the next failure starts from the short wait.
  renderer.on(CliRenderEvents.FRAME, () => {
    wait = REDRAW_MS;
  });
  renderer.on(CliRenderEvents.DESTROY, () => clearTimeout(timer));
}

/** What /restart does, with its parts passed in so a test can drive it. */
export function restarter(d: {
  demo: boolean;
  rt: Pick<Runtime, "restart" | "cancelRestart"> & Partial<Pick<Runtime, "restoring">>;
  notice: (text: string) => void;
  isReloading: () => boolean;
  /** Resolves once no editor has the screen. */
  editorClosed?: () => Promise<void>;
  saveDraft: () => void;
  quit: (code: number) => Promise<void>;
}) {
  /** One asked for while tasks are restored, until it goes ahead. */
  let waiting: object | undefined;
  return async (cancel: boolean) => {
    if (d.demo) return d.notice("The demo can't restart.");
    if (cancel && waiting) {
      waiting = undefined;
      return d.notice("Restart cancelled. Work carries on.");
    }
    if (cancel) return void d.rt.cancelRestart();
    const wait = d.rt.restoring?.();
    if (wait) {
      const mine = (waiting = {});
      await wait;
      // Cancelled, or asked for again since.
      if (waiting !== mine) return;
      waiting = undefined;
    }
    if (d.isReloading()) return d.notice("Orbit is reloading, so it won't restart.");
    log("tui", "restart");
    const asked = d.rt.restart();
    if ("already" in asked) return;
    if ("refused" in asked) return d.notice(asked.refused);
    if (!(await asked.done)) return;
    await d.editorClosed?.();
    d.saveDraft();
    await d.quit(RESTART_EXIT);
  };
}

export async function run(opts: {
  cwd: string;
  demo: boolean;
  heavy?: boolean;
  state?: DemoState;
  supervisor?: SupervisorClient /** bin/orbit started this one after a restart, in the same terminal. */;
  relaunched?: boolean /** What the supervisor can do with a screen left up, from src/cli.ts. */;
  screen?: { keeps: boolean; kept: boolean; tty?: string };
}) {
  const rt = await startRuntime(opts).catch((e) => {
    if (!(e instanceof UnknownAgentError)) throw e;
    console.error(e.message);
    process.exit(1);
  });
  const { model } = rt;
  // The old picture stays up until the new screen can match it. Any other start draws now, and tasks come back behind it.
  if (rt.reloaded) await rt.restored;
  // Taken on every start, and used only after a reload, so a fresh start never opens where an old one was.
  const saved = opts.demo ? undefined : takeView(opts.cwd);
  const back = rt.reloaded ? saved : undefined;
  // The personal config says whether threads open quiet or full. A file that doesn't parse leaves them quiet.
  if (!opts.demo) model.configureQuiet((await tuiThreads().catch(() => "quiet" as const)) !== "full");

  // The demo draws your icons and takes your keys too.
  setIcons(tuiIcons());
  setKeys(tuiKeys());
  // The demo downloads nothing.
  if (!opts.demo && tuiDownloadParsers()) setParsers(createParsers());

  // A task saved with no stage list of its own is drawn with the repo's, and the orbit draws a ring for each of its stages.
  if (!opts.demo)
    await loadWorkflow(opts.cwd).then(
      (w) => setFallbackLifecycle(w.lifecycle, w.defaultLifecycle),
      () => {},
    );

  if (back) model.loadView(back.state);

  // What was listening before OpenTUI, which puts the terminal back as the process exits.
  const onExit = process.listeners("exit");
  const kept = opts.screen?.kept ? keptScreen(opts.screen.tty) : undefined;
  // Orbit owns shutdown, so Ctrl+C, closing the tab and kill all stop its agents and server too.
  const starting = createCliRenderer({
    exitOnCtrlC: false,
    exitSignals: [],
    ...(kept && { screenMode: "main-screen", clearOnShutdown: false }),
  });
  // Keys typed during a reload wait in the terminal until there's an input to type them into.
  if (back) process.stdin.pause();
  if (kept) process.on("exit", kept.leave);
  const renderer = await starting;
  if (opts.screen?.keeps) opts.supervisor?.tookScreen();
  handleRenderErrors(renderer);
  const clipboard = createClipboard({
    host: createHostClipboard(),
    terminal: createRendererClipboardAdapter(renderer),
  });
  // Tell the terminal what Orbit is doing (OSC 7501), only when it changes. OpenTUI writes it through its own output.
  // While an editor has the screen, nothing is written to it.
  const writes = terminalWrites({
    held: () => editor.hasScreen,
    status: (s) => renderer.setProgramStatus(s),
    bytes: (b) => {
      try {
        process.stdout.write(b);
      } catch {}
    },
  });
  const editor = createEditor({
    renderer: kept
      ? {
          suspend: async () => {
            await renderer.suspend();
            kept.lend();
          },
          resume: async () => {
            kept.takeBack();
            await renderer.resume();
          },
        }
      : renderer,
    command: () => editorCommand(),
    hint: (t) => model.setHint(t),
    refuse: () =>
      opts.demo
        ? "The demo has no files to open"
        : reloading
          ? "Orbit is reloading. Try again once it's back."
          : rt.restartCommitted
            ? "Orbit is restarting. Try again once it's back."
            : undefined,
    onBack: () => writes.back(),
    onIdle: () => userChanged(),
  });
  const report = statusReporter((s) => {
    log("tui", "program_status", { ...s });
    writes.status(s);
  });
  createRoot(() =>
    createEffect(() =>
      report(
        programStatus({
          busy: model.state.busy,
          working: model.state.tasks.filter((t) => t.status === "working").length,
          waiting: model.waiting().filter((m) => !m.waits).length,
          waits: model.waiting().filter((m) => m.waits).length,
          plan: !!model.state.plan,
        }),
      ),
    ),
  );
  // One terminal notification for each new stop. Only the TUI writes them. Raw bytes go straight to stdout, in one small write.
  if (!opts.demo && tuiNotify()) {
    const notify = createNotifier(writes.bytes);
    // Once the asks the last run left are back, since they aren't new.
    void rt.restored.then(
      () =>
        createRoot(() =>
          createEffect(() => notify({ waiting: model.waiting(), tasks: model.state.tasks, plan: model.state.plan })),
        ),
      () => {},
    );
  }
  let quitting = false;
  let reloading = false;
  const quit = async (code = 0) => {
    if (quitting) return;
    quitting = true;
    // You can quit after a restart has committed and before it exits, so the exit code says which this is.
    rt.stop({ restarts: code === RESTART_EXIT });
    await close();
    // The supervisor starts a new Orbit on RELOAD_EXIT, and stops its agents on any other. RESTART_EXIT asks to start in full.
    process.exit(code);
  };
  /** Leaves the screen and puts the terminal back. */
  const close = async () => {
    await editor.stop();
    await clipboard.dispose().catch(() => {});
    try {
      renderer.setProgramStatus({ state: "clear" });
    } catch {}
    renderer.destroy();
    // Wait for the terminal reset to reach the terminal, so it isn't left in raw mode with the mouse on.
    await renderer.closed.catch(() => {});
    kept?.leave();
  };
  // A start that failed, so the supervisor keeps the agents and offers to try again. The runtime isn't stopped: that would close them.
  rt.restored.catch(async (e) => {
    if (quitting) return;
    quitting = true;
    await close();
    writeTerminal(`${e instanceof Error ? (e.stack ?? e.message) : e}\n`, 2);
    process.exit(1);
  });
  let readDraft: (() => Draft | undefined) | undefined;
  let readPlace: (() => Place) | undefined;
  /** The newest frame, noted from the moment a reload is ready to hand over. */
  let picture: Picture | undefined;
  /** Stops with the screen still up, and has the supervisor start the next Orbit on it. */
  const handOver = async () => {
    // From here on, keys stay in the terminal for the next one.
    process.stdin.pause();
    if (quitting) return;
    saveDraft(opts.cwd, readDraft?.());
    const state = model.view();
    const { noteEmpty, ...place } = readPlace?.() ?? {};
    // The draft is then the message the note put aside, so you're back to picking its line.
    if (noteEmpty && state.comment)
      Object.assign(state, { comment: { ...state.comment, typing: undefined }, replying: false });
    renderer.addPostProcessFn((buffer) => {
      picture = pictureOf(buffer);
    });
    renderer.requestRender();
    await Promise.race([renderer.idle(), Bun.sleep(500)]);
    if (!opts.screen?.keeps) return saveView(opts.cwd, { state, place, picture });
    quitting = true;
    rt.stop();
    await editor.stop();
    await clipboard.dispose().catch(() => {});
    renderer.stop();
    await Promise.race([renderer.idle(), Bun.sleep(500)]);
    saveView(opts.cwd, { state, place, picture });
    // The supervisor kills this process, so what it does as it exits is done now.
    for (const run of onExit) (run as (code: number) => void)(RELOAD_EXIT);
    opts.supervisor!.leftScreen();
    // It didn't, so this one quits the usual way.
    await Bun.sleep(5000);
    renderer.destroy();
    await renderer.closed.catch(() => {});
    process.exit(RELOAD_EXIT);
  };
  const gate = reloadGate({
    hasText: () => !!readDraft?.(),
    held: () => editor.busy,
    notice: (t) => model.notice(t),
    start: () => void reload(),
  });
  const userChanged = () => {
    gate.changed();
    rt.userChanged();
  };
  /** /reload: start again on the code on disk. Agents keep working, and the new Orbit picks up their turns. */
  const reload = async () => {
    if (reloading || opts.demo) {
      if (opts.demo) model.notice("The demo can't reload.");
      return;
    }
    if (rt.restarting)
      return model.notice("Orbit is waiting to restart, so it won't reload. Run /restart cancel to stop waiting.");
    reloading = true;
    log("tui", "reload");
    await rt.reload();
    await handOver();
    await quit(RELOAD_EXIT);
  };
  /** /restart: start Orbit again in full, once running turns have ended. /restart cancel stops the wait. */
  const restart = restarter({
    demo: opts.demo,
    rt,
    notice: (t) => model.notice(t),
    isReloading: () => reloading,
    editorClosed: () => editor.idle(),
    // Taken once the wait ends, so what you typed while it waited is kept.
    saveDraft: () => saveDraft(opts.cwd, readDraft?.()),
    quit,
  });
  /** A slash command from the chat's input. */
  const command = async (name: string, args?: string) => {
    // The arguments aren't logged: a server's URL or args can hold secrets.
    log("tui", "slash", { name });
    if (name === "mcp") return rt.mcpCommand(args);
    if (name === "new" || name === "clear") return rt.newCommand(name);
    if (name === "model") return rt.modelCommand();
    if (name === "agents") return rt.agentsCommand();
    if (name === "resume") return rt.resumeCommand();
    if (name === "setup") return void rt.say("/setup");
    // With no name, the chat says which saved prompts there are.
    if (name === "run") return void rt.say("/run");
    if (name === "reload") return reload();
    if (name === "restart") return restart(args === "cancel");
    if (name === "quit") return quit();
    if (name === "halt") return model.notice(haltCommand(opts.cwd, model.state.halted ? ["--lift"] : []).join(" "));
    if (name === "summary") return model.shell("orbit summary", await summary(opts.cwd).catch((e) => String(e)), 0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const)
    process.on(sig, () => {
      // Pressed in the editor, ctrl+c and ctrl+\ reach every program on the terminal. They're the editor's.
      if (editor.hasScreen && (sig === "SIGINT" || sig === "SIGQUIT")) return;
      void quit();
    });
  rt.onReload(() => gate.request());
  rt.onConfigReload({ start: () => void reload(), userWait: gate.wait });

  const placed = back && holdPicture(renderer, back.picture);
  void placed?.then((held) => {
    log("tui", "reload_drawn", { ...held, kept: !!kept });
    process.stdin.resume();
  });
  renderer.once(CliRenderEvents.FRAME, () => {
    logStep("first_draw", process.uptime() * 1000);
    const label = () => {
      showWhileSlow(rt.restored, (on) => model.setRestoring(on));
      showWhileSlow(rt.ready, (on) => model.setStarting(on ? rt.orchestratorAgent() : undefined));
    };
    // After a reload the first frames are the old picture, so nothing new shows until it's lifted.
    if (placed) void placed.then(label);
    else label();
  });
  await render(
    () => (
      <App
        model={model}
        draft={opts.demo ? undefined : takeDraft(opts.cwd)}
        onDraftReader={(read) => (readDraft = read)}
        place={back?.place}
        placed={placed}
        onPlaceReader={(read) => (readPlace = read)}
        onDraftChange={userChanged}
        onQuit={() => void quit()}
        onCommand={(name, args) => void command(name, args)}
        agent={rt.orchestratorName}
        onChangeModel={(taskId) => void rt.changeModelCommand(taskId)}
        onOpenEditor={(task, at) => {
          void editor.open(task, at);
          rt.userChanged();
        }}
        onPick={(pick) => void rt.pickModel(pick)}
        onResume={(acp) => rt.resumeSession(acp)}
        // The demo writes nothing, so its prompts last only while it runs.
        prompts={opts.demo ? undefined : filePrompts(opts.cwd)}
        colours={opts.demo ? undefined : fileColours(opts.cwd, rt.reloaded || !!opts.relaunched)}
        rail={opts.demo ? undefined : fileRail(opts.cwd)}
        // The host clipboard when Orbit runs on your machine, the terminal's (OSC 52) over SSH.
        onCopy={(text) => void clipboard.writeText(text, { destination: "best-available" }).catch(() => {})}
        onShell={(command) => runShell(command, opts.cwd)}
        onDecide={(id, choice) => void rt.userDecide(id, choice)}
        agentFor={rt.agentFor}
        // The demos show hands-on, where a reply on a build stage goes to the worker.
        autonomy={() => (opts.demo ? "hands-on" : autonomyNow(opts.cwd))}
        onLifecycle={(taskId, name) =>
          void rt
            .switchLifecycle(taskId, name)
            .catch((e) => model.notice(e instanceof Error ? e.message : String(e), "bad"))
        }
        onReply={(taskId, text, images) => void rt.userReply(taskId, text, images)}
        onSubmit={(text, images, picked) => void rt.say(text, images, picked)}
        onDismissQuestion={() => rt.dismissQuestion()}
      />
    ),
    renderer,
  );
}

/** The autonomy level, read from the config files as the runtime reads it when it routes a reply. Kept for a second, so drawing never reads files on every frame. */
let autonomySeen: { at: number; level: ReturnType<typeof autonomyOf> } | undefined;
function autonomyNow(cwd: string) {
  if (autonomySeen && Date.now() - autonomySeen.at < 1000) return autonomySeen.level;
  const read = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) ?? {};
    } catch {
      return {};
    }
  };
  const level = autonomyOf(read(join(cwd, ".orbit/config.json")), read(join(homedir(), ".config/orbit/config.json")));
  autonomySeen = { at: Date.now(), level };
  return level;
}

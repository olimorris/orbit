import { agentKinds, agentLabel, effortOption, isAgent, spec, type AgentKind } from "../agents/registry.ts";
import { keepsAgentMcp, probeAgent, type OfferedOption, type Probed } from "../acp/session.ts";
import type { Settings } from "../config/load.ts";
import { log, logError } from "../log.ts";
import type { AgentOffers } from "../tasks/model-pick.ts";
import { guardRefusal, type Engine } from "../tasks/engine.ts";
import { demoPickGroups, demoRunning } from "../tui/demo.ts";
import type { Model } from "../tui/model.ts";
import type { Pick as ModelPick, PickChoice, PickGroup, PickSeat } from "../tui/windows/picker-state.ts";
import type { Conversation } from "./conversation.ts";

type Options = {
  repo: string;
  demo: boolean;
  model: Model;
  conversation: Conversation;
  engine: Pick<Engine, "openAgents" | "changeModel">;
  /** The orchestrator's settings, read as they stand each time: a pick changes them in place. */
  settings: Settings["orchestrator"];
  /** Whether the orchestrator keeps the agent's own MCP servers now. */
  agentMcp: () => boolean;
  /** Reads the config options another agent offers. */
  probe?: (agent: AgentKind) => Promise<Probed>;
  /** Shows the orchestrator's agent and model. live: by the live session's own name for it. */
  showAgent: (live: boolean, force: boolean) => void;
  note: (text: string, tone?: Parameters<Model["notice"]>[1]) => void;
};

const MODEL_STAYS = "its model stays";
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** An agent's model option: the one named "model", or in the model category. */
const modelOptionOf = (options: OfferedOption[]) =>
  options.find((o) => o.id === "model") ?? options.find((o) => o.category === "model");

/** A picker group's rows and effort from the config options an agent offers. */
function groupOf(kind: AgentKind, options: OfferedOption[]): Partial<PickGroup> {
  const named = (o: OfferedOption | undefined): PickChoice[] =>
    (o?.choices ?? o?.values.map((value) => ({ value })) ?? []).map((c) => ({
      value: c.value,
      name: (c as { name?: string }).name ?? c.value,
      ...((c as { description?: string }).description ? { desc: (c as { description?: string }).description } : {}),
    }));
  const models = named(modelOptionOf(options));
  if (!models.length) return { state: "unavailable", reason: `${agentLabel(kind)} offers no models to pick.` };
  const effort = effortOption(spec(kind), options);
  return { state: "ready", models, efforts: named(effort), effort: effort?.current };
}

/** What an agent offers to pick, as the picker lists it, for a model the user names in the chat. options: its live session's. Without them it's probed. */
export async function agentOffers(
  kind: AgentKind,
  repo: string,
  options?: OfferedOption[],
  probe = (k: AgentKind) => probeAgent(k, repo),
): Promise<AgentOffers> {
  try {
    const { models, efforts, reason } = groupOf(kind, options?.length ? options : (await probe(kind)).options);
    return models ? { models, efforts: efforts ?? [] } : { reason: reason! };
  } catch (e) {
    return {
      reason: `Orbit couldn't read ${agentLabel(kind)}'s models: ${oneLine(e instanceof Error ? e.message : String(e))}`,
    };
  }
}

/** /model and /agents, for the orchestrator, and changeModel, for a task's workers and reviewers. They share one picker. */
export function modelCommands(o: Options) {
  const { repo, demo, model, conversation, engine, settings, note } = o;

  /** The model and effort the orchestrator runs now: the live session's, else what the settings say. */
  const orchestratorNow = () => {
    const kind = settings.agent as AgentKind;
    const live = conversation.session?.options;
    const modelOption = live && modelOptionOf(live);
    const effort = isAgent(kind) ? effortOption(spec(kind), live) : undefined;
    return {
      agent: kind as string,
      model: modelOption?.current ?? settings.model,
      effort: effort?.current ?? settings.effort,
    };
  };

  /** What can't run the orchestrator, in a line, or undefined when it can. */
  const cantRun = (kind: AgentKind): string | undefined => {
    const refused = guardRefusal(kind, "orchestrator");
    if (refused) return refused;
    if (o.agentMcp() && !keepsAgentMcp(kind))
      return `${agentLabel(kind)} can't keep its own MCP servers, which orchestrator.useAgentsOwnMcpServers turns on.`;
  };

  let pickerRun = 0;
  /** /model and /agents: open the picker on its models or its agents. The running agent's list comes from its live session, every other agent's from a probe. */
  const openPicker = (view: "models" | "agents", name: string) => {
    if (!conversation.change({ reloading: `Run /${name}`, busy: MODEL_STAYS })) return;
    const run = ++pickerRun;
    const now = orchestratorNow();
    // The demo reads no agent: it shows sample ones, and pick refuses to apply.
    if (demo)
      return model.openModelPicker({
        groups: demoPickGroups,
        view,
        agent: demoRunning.agent,
        efforts: {},
        running: demoRunning,
      });
    model.openModelPicker({ groups: checking(), view, agent: now.agent, efforts: {}, running: now });
    fillGroups(run, cantRun, (kind) => (kind === now.agent ? conversation.session?.options : undefined));
  };
  /** Every agent, none of them read yet. */
  const checking = () =>
    agentKinds().map(
      (kind): PickGroup => ({ agent: kind, label: agentLabel(kind), state: "checking", models: [], efforts: [] }),
    );
  /** Fills the open picker's agents: why one can't run, what's known of it already, or what its probe says. */
  const fillGroups = (
    run: number,
    refused: (kind: AgentKind) => string | undefined,
    known?: (kind: AgentKind) => OfferedOption[] | undefined,
  ) => {
    const probe = o.probe ?? ((kind: AgentKind) => probeAgent(kind, repo));
    const show = (kind: AgentKind, patch: Partial<PickGroup>) => {
      if (run === pickerRun) model.setModelGroup(kind, patch);
    };
    for (const kind of agentKinds()) {
      const why = refused(kind);
      if (why) {
        show(kind, { state: "unavailable", reason: why });
        continue;
      }
      const options = known?.(kind);
      if (options?.length) {
        show(kind, groupOf(kind, options));
        continue;
      }
      probe(kind).then(
        (p) => show(kind, groupOf(kind, p.options)),
        (e) => show(kind, { state: "unavailable", reason: oneLine(e instanceof Error ? e.message : String(e)) }),
      );
    }
  };

  /** An agent that can't take a role, as a picker row. */
  const refusedGroup = (kind: AgentKind, reason: string): PickGroup => ({
    agent: kind,
    label: agentLabel(kind),
    state: "unavailable",
    reason,
    models: [],
    efforts: [],
  });
  /** The workers and reviewers the demo shows: sample ones, on what the sample orchestrator runs. */
  const demoSeats = (): PickSeat[] =>
    (
      [
        ["Worker", "the worker", "implement"],
        ["Reviewer claude/opus", "reviewer claude/opus", "review"],
      ] as const
    ).map(([name, who, role]) => ({
      key: name,
      name,
      who,
      running: demoRunning,
      own: Object.fromEntries(
        agentKinds().flatMap((kind) => {
          const why = guardRefusal(kind, role);
          return why ? [[kind, refusedGroup(kind, why)]] : [];
        }),
      ),
    }));

  /** changeModel in a task's thread: the picker on its workers and reviewers with work left. It opens whatever the orchestrator is doing. */
  const changeModelCommand = async (taskId: string) => {
    if (conversation.isReloading) return model.setHint("Orbit is reloading. Try again once it's back.");
    const open = (groups: PickGroup[], seats: PickSeat[]) =>
      model.openModelPicker({
        groups,
        view: "seats",
        task: { id: taskId, seats, at: 0 },
        agent: seats[0]!.running.agent,
        efforts: {},
        running: seats[0]!.running,
      });
    if (demo) {
      const status = model.state.tasks.find((t) => t.id === taskId)?.status;
      return status === "done" || status === "dropped"
        ? model.setHint(`${taskId} is ${status}, so its models can't change`)
        : open(demoPickGroups, demoSeats());
    }
    const found = await engine.openAgents(taskId);
    if ("why" in found) return model.setHint(found.why);
    const run = ++pickerRun;
    const { agents } = found;
    open(
      checking(),
      agents.map((a) => {
        const own: Record<string, PickGroup> = {};
        for (const kind of agentKinds()) {
          const why = a.refused[kind];
          if (why) own[kind] = refusedGroup(kind, why);
          // Its live session knows its agent's models already.
          else if (kind === a.now.agent && a.options?.length)
            own[kind] = { ...refusedGroup(kind, ""), reason: undefined, ...groupOf(kind, a.options) };
        }
        return { key: a.key, name: a.name, who: a.who, running: a.now, ...(a.next ? { next: a.next } : {}), own };
      }),
    );
    // An agent none of them can use isn't started to read its models. The rest are read afresh: another's live session would lend its effort.
    fillGroups(run, (kind) => (agents.every((a) => a.refused[kind]) ? agents[0]!.refused[kind] : undefined));
  };

  /** Enter on a model for a task's worker or reviewer. The thread says what happened. A refusal goes in the chat too, since the hint is brief. */
  const pickForTask = async (pick: ModelPick, seat: NonNullable<ModelPick["seat"]>) => {
    const refuse = (why: string) => {
      model.setHint(why);
      note(why, "bad");
    };
    if (demo) return refuse("The demo can't change a task's model.");
    if (conversation.isReloading) return refuse("Orbit is reloading. Pick again once it's back.");
    try {
      await engine.changeModel(seat.task, seat.key, pick);
    } catch (e) {
      refuse(e instanceof Error ? e.message : String(e));
    }
  };
  const modelCommand = () => openPicker("models", "model");
  const agentsCommand = () => openPicker("agents", "agents");

  /** Enter in the picker: changes a task's worker or reviewer, or the orchestrator for this run of Orbit. Neither writes config. */
  const pickModel = async (pick: ModelPick) => {
    if (pick.seat) return pickForTask(pick, pick.seat);
    const change = conversation.change({
      demo: "The demo can't change the orchestrator's model.",
      reloading: "Run /model",
      busy: MODEL_STAYS,
    });
    if (!change) return;
    const now = orchestratorNow();
    const sameAgent = pick.agent === now.agent;
    const modelChanged = pick.model !== now.model;
    const effortChanged = pick.effort !== undefined && pick.effort !== now.effort;
    if (sameAgent && !modelChanged && !effortChanged) return;
    log("engine", "orchestrator_pick", { agent: pick.agent, model: pick.model, effort: pick.effort, sameAgent });
    const ref = { agent: pick.agent, model: pick.model, effort: pick.effort ?? (sameAgent ? now.effort : undefined) };
    const keep = (inPlace = false) => {
      conversation.pickedModel(ref);
      o.showAgent(inPlace, true);
    };
    const runs = `${sameAgent ? "" : agentLabel(pick.agent) + " "}${pick.model}${ref.effort ? ` at ${ref.effort} effort` : ""}`;
    const fresh = {
      chat: "new" as const,
      notice: `The orchestrator now runs ${runs}. It started a fresh conversation to switch.`,
    };
    // The same agent, and it offers the option: set it on the session, so the chat and its context stay. Turns are held
    // until it's set, or a message sent meanwhile would start one on a session that a failure then closes.
    const session = conversation.session;
    if (sameAgent && session?.setOption) {
      const held = change.hold();
      try {
        if (modelChanged) await session.setOption("model", pick.model);
        if (effortChanged) await session.setOption("effort", pick.effort!);
        keep(true);
        return note(`The orchestrator now runs ${runs}.`);
      } catch (e) {
        logError("acp", "orchestrator_set_option", e);
        keep();
        return held.start(fresh);
      } finally {
        held.release();
      }
    }
    keep();
    change.start(fresh);
  };

  return { modelCommand, agentsCommand, changeModelCommand, pickModel };
}

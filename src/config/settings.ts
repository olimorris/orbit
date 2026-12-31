import { DEFAULT_ICONS, isIcon, type IconName, type Icons } from "../tui/icons.ts";
import { readKeys, type Keys } from "../tui/keys.ts";
import { autonomyTable, type Level } from "./autonomy.ts";
import { isMap } from "./lifecycle.ts";
import { ALLOWED_SITES, isFullFolder, isSite, SANDBOX_ALLOWS, type SandboxAllows } from "./without-sandbox.ts";

/**
 * Every simple setting, in one table: the files that may set it, its check, its default and when a change counts. The
 * loaders and checkConfig (workflow.ts), readWorkflow (workflow-reading.ts), `orbit config` (commands/config.ts) and
 * takesEffect (change.ts) all read it, so a new simple setting is one more entry here. Roles, lifecycles, the merge policy
 * and lists merged by name are code.
 */

/** The three config files, as Orbit shows them. team is the repo's config.json and mine the personal one. */
export const FILES = {
  workflow: ".orbit/workflow.yaml",
  team: ".orbit/config.json",
  mine: "~/.config/orbit/config.json",
} as const;
export type Layer = keyof typeof FILES;
/** Each file as parsed. One left out counts as empty. */
export type Layers = Partial<Record<Layer, unknown>>;

/** What a default can come from, besides the table itself. No level is balanced. */
export type Given = { level?: Level; editor?: string };

/** name: the setting's full name. used: the value a bad one gives. decides: whether this bad value picks what Orbit uses, which it doesn't when another file's value wins. instead: that other file's value. */
type At = { name: string; used: unknown; decides: boolean; instead?: { value: unknown; from: Layer } };
/** A written value as Orbit reads it. No value means it's bad as a whole. problems: one plain line each. */
type Read<T> = { value?: T; problems: string[] };

export type Setting<T> = {
  /** The files that may set it, the winning one first. */
  files: readonly Layer[];
  read: (raw: unknown, at: At) => Read<T>;
  default: (given: Required<Pick<Given, "level">> & Given) => T;
  /** Where the default comes from, when that isn't Orbit. */
  defaultFrom?: "level" | "$EDITOR";
  /** What a bad value gives. Unset, it's as if the file didn't set it. Set, no other file is read: it's the default, or this value. */
  ifBad?: "default" | { value: T };
  /** null counts as a bad value, though it isn't reported. Unset, null is as good as not written. */
  nullIsBad?: true;
  /** null is reported as a bad value is, though it still counts as not written. */
  reportNull?: true;
  /** now: Orbit reads it again as it runs. reload: after /reload or a restart. orchestrator: in the orchestrator's next session, which a reload alone doesn't start. */
  changeCounts: "now" | "reload" | "orchestrator";
  /** The orchestrator's session has it too, so for that one a change counts as `orchestrator` says. */
  reachesOrchestrator?: true;
  /** How `orbit config` shows the value, when the plain way doesn't say enough. */
  show?: (value: T) => string;
};

const EITHER = ["mine", "team"] as const,
  PERSONAL = ["mine"] as const,
  WORKFLOW = ["workflow"] as const;

const setting = <T>(s: Setting<T>) => s;

const wholeFrom = (least: number) => (v: unknown) =>
  Number.isInteger(v) && (v as number) >= least ? (v as number) : undefined;
const aboveZero = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
const onOff = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

type So = (at: At) => string;
const skipped: So = () => "it's skipped";
const off: So = () => "it's off";
const defaultApplies: So = ({ used }) => `the default ${JSON.stringify(used)} applies`;
/** As defaultApplies, unless another file's value wins. */
const winnerApplies: So = (at) =>
  at.instead ? `the ${JSON.stringify(at.instead.value)} in ${FILES[at.instead.from]} applies` : defaultApplies(at);

/** Reads a value with `parse`, which gives undefined for a bad one. The problem shows the value and says what it must be. */
const mustBe =
  <T>(parse: (raw: unknown) => T | undefined, what: string, so: So) =>
  (raw: unknown, at: At): Read<T> => {
    const value = parse(raw);
    return value === undefined
      ? { problems: [`${at.name} is ${JSON.stringify(raw)}. It must be ${what}, so ${so(at)}.`] }
      : { value, problems: [] };
  };
/** As mustBe, with a problem that doesn't show the value. */
const orElse =
  <T>(parse: (raw: unknown) => T | undefined, what: string, so: So) =>
  (raw: unknown, at: At): Read<T> => {
    const value = parse(raw);
    return value === undefined ? { problems: [`${at.name} isn't ${what}, so ${so(at)}.`] } : { value, problems: [] };
  };
/** One of a few words. */
const oneOf = <T extends string>(words: readonly T[], so: So) =>
  mustBe(
    (v) => words.find((w) => w === v),
    words
      .map((w) => JSON.stringify(w))
      .join(", ")
      .replace(/, (?=[^,]*$)/, " or "),
    so,
  );
/** A list of text. Entries that aren't text are skipped, and the rest count. */
const texts =
  (so: string) =>
  (raw: unknown, { name }: At): Read<string[]> => {
    if (!Array.isArray(raw)) return { problems: [`${name} isn't a list, so ${so}.`] };
    const value = raw.filter((v): v is string => typeof v === "string");
    return {
      value,
      problems: value.length < raw.length ? [`${name} holds entries that aren't text, so they're skipped.`] : [],
    };
  };

/** A hook is one command or a list of them. */
const commandsOf = (raw: unknown): string[] | undefined =>
  typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.every((c) => typeof c === "string") ? raw : undefined;
const hook = (unset = "none", so: So = skipped) =>
  setting<string[] | undefined>({
    files: WORKFLOW,
    read: orElse(commandsOf, "a command or a list of commands", so),
    default: () => undefined,
    changeCounts: "reload",
    show: (v) => (v ? v.join(", ") || "none" : unset),
  });

/** A command as its words: a list as it is, or text split at its spaces. Undefined for anything else, or nothing. */
function commandWords(raw: unknown): string[] | undefined {
  const words =
    typeof raw === "string"
      ? raw.split(/\s+/).filter(Boolean)
      : Array.isArray(raw) && raw.every((w) => typeof w === "string")
        ? (raw as string[])
        : [];
  return words[0] ? words : undefined;
}

/** A list of folders, each written in full. so: what follows from a value that isn't a list. */
const folders =
  (so: string) =>
  (raw: unknown, { name }: At): Read<string[]> => {
    if (!Array.isArray(raw)) return { problems: [`${name} isn't a list, so ${so}.`] };
    const value = raw.filter(isFullFolder);
    return {
      // With no good entry, the file gives nothing.
      ...(value.length || !raw.length ? { value } : {}),
      problems: raw.flatMap((v, i) =>
        isFullFolder(v)
          ? []
          : [
              `${name}[${i}] is ${JSON.stringify(v)}. It must be a folder that is absolute or starts with ~/, so it's skipped.`,
            ],
      ),
    };
  };

/** A list of sites. It only ever limits, so a bad value allows none rather than any. */
const sites = (raw: unknown, { name }: At): Read<string[]> => {
  if (!Array.isArray(raw))
    return { value: [], problems: [`${name} isn't a list, so only each agent's own sites are allowed.`] };
  return {
    value: raw.filter(isSite),
    problems: raw.flatMap((v, i) =>
      isSite(v)
        ? []
        : [
            `${name}[${i}] is ${JSON.stringify(v)}. It must be a host name like "docs.example.com" or "*.example.com", so it's skipped.`,
          ],
    ),
  };
};

/** An entry of each list in sandboxAllows: what's good, and what a bad one must be. A wildcard would open more than the entry names. */
const isPlainPath = (v: unknown) => isFullFolder(v) && !/[*?[\]]/.test(v);
const ALLOWS: Record<keyof SandboxAllows, [good: (v: unknown) => boolean, must: string]> = {
  writableFolders: [isPlainPath, "a folder that is absolute or starts with ~/, with no wildcard"],
  unixSockets: [isPlainPath, "one socket's path that is absolute or starts with ~/, with no wildcard"],
  localPorts: [
    (v) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65_535,
    "a port number from 1 to 65535",
  ],
};
const ALLOWS_KEYS = Object.keys(ALLOWS) as (keyof SandboxAllows)[];
/** What opens in the orchestrator's sandbox. A bad entry opens nothing, and the good ones still count. */
function sandboxAllows(raw: unknown, { name }: At): Read<SandboxAllows> {
  if (!isMap(raw)) return { problems: [`${name} isn't an object, so it opens nothing.`] };
  const value: Record<string, unknown[]> = {},
    problems: string[] = [];
  for (const [key, list] of Object.entries(raw)) {
    const at = `${name}.${key}`;
    if (!Object.hasOwn(ALLOWS, key)) {
      problems.push(
        `${at} isn't a setting, so it's skipped. ${name} takes ${ALLOWS_KEYS.slice(0, -1).join(", ")} and ${ALLOWS_KEYS.at(-1)}.`,
      );
      continue;
    }
    if (list === null || list === undefined) continue;
    if (!Array.isArray(list)) {
      problems.push(`${at} isn't a list, so it opens nothing.`);
      continue;
    }
    const [good, must] = ALLOWS[key as keyof SandboxAllows];
    list.forEach((v, i) => {
      if (!good(v)) problems.push(`${at}[${i}] is ${JSON.stringify(v)}. It must be ${must}, so it's skipped.`);
    });
    const kept = list.filter(good);
    if (kept.length) value[key] = kept;
  }
  return { value: value as SandboxAllows, problems };
}

const isIconName = (name: string): name is IconName => Object.hasOwn(DEFAULT_ICONS, name);
function readIcons(raw: unknown, at: At): Read<Partial<Icons>> {
  const names = Object.keys(DEFAULT_ICONS).join(", ");
  if (!isMap(raw))
    return {
      problems: [
        `${at.name} is ${JSON.stringify(raw)}. It must be an object with any of ${names}, so the default icons are used.`,
      ],
    };
  const value: Partial<Icons> = {};
  const problems: string[] = [];
  for (const [name, v] of Object.entries(raw)) {
    if (!isIconName(name))
      problems.push(`${at.name}.${name} isn't an icon name, so it's skipped. The names are ${names}.`);
    else if (!isIcon(v))
      problems.push(
        `${at.name}.${name} is ${JSON.stringify(v)}. It must be text one or two cells wide, so the default ${DEFAULT_ICONS[name]} is used.`,
      );
    else value[name] = v;
  }
  return { ...(Object.keys(value).length || !problems.length ? { value } : {}), problems };
}
function readTuiKeys(raw: unknown): Read<Partial<Keys>> {
  const { own, problems } = readKeys(raw);
  return { ...(Object.keys(own).length || !problems.length ? { value: own } : {}), problems };
}
/** Changed icons or keys, each by name. */
const changes = (none: string) => (v: object) =>
  Object.entries(v)
    .map(([name, to]) => `${name} ${to}`)
    .join(", ") || none;

export const SETTINGS = {
  "orchestrator.compactAtTokens": setting({
    files: EITHER,
    read: mustBe(wholeFrom(0), "a whole number of 0 or more", defaultApplies),
    default: () => 120_000,
    changeCounts: "reload",
  }),
  "orchestrator.foundIssues": setting<Level["foundIssues"]>({
    files: EITHER,
    read: oneOf(["ask", "roadmap", "task"], (at) => (at.decides ? `it's ${JSON.stringify(at.used)}` : skipped(at))),
    default: ({ level }) => level.foundIssues,
    defaultFrom: "level",
    ifBad: { value: "roadmap" },
    nullIsBad: true,
    changeCounts: "reload",
  }),
  "orchestrator.reviewNits": setting<Level["reviewNits"]>({
    files: EITHER,
    read: oneOf(["ignore", "roadmap", "task"], (at) => (at.decides ? `it's ${JSON.stringify(at.used)}` : skipped(at))),
    default: ({ level }) => level.reviewNits,
    defaultFrom: "level",
    ifBad: { value: "roadmap" },
    nullIsBad: true,
    changeCounts: "reload",
  }),
  "orchestrator.pickSkillsForTasks": setting({
    files: EITHER,
    read: orElse(onOff, "true or false", off),
    default: () => false,
    ifBad: "default",
    nullIsBad: true,
    changeCounts: "reload",
  }),
  "orchestrator.useAgentsOwnMcpServers": setting({
    files: EITHER,
    read: orElse(onOff, "true or false", off),
    default: () => false,
    ifBad: "default",
    nullIsBad: true,
    changeCounts: "reload",
  }),
  "orchestrator.editableFolders": setting<string[]>({
    files: PERSONAL,
    read: folders("Orbit can write in no folder outside the repo"),
    default: () => [],
    changeCounts: "now",
  }),
  [SANDBOX_ALLOWS]: setting<SandboxAllows>({
    files: PERSONAL,
    read: sandboxAllows,
    default: () => ({}),
    changeCounts: "orchestrator",
    show: (v) =>
      ALLOWS_KEYS.flatMap((key) => (v[key]?.length ? [`${key} ${v[key].join(", ")}`] : [])).join("; ") ||
      "nothing more",
  }),
  "workers.max": setting({
    files: EITHER,
    read: mustBe(wholeFrom(1), "a whole number of 1 or more", winnerApplies),
    default: () => 3,
    ifBad: "default",
    changeCounts: "reload",
  }),
  "workers.startOverlappingTasks": setting({
    files: EITHER,
    read: mustBe(onOff, "true or false", skipped),
    default: () => true,
    changeCounts: "reload",
  }),
  "workers.maxAcrossRepos": setting<number | undefined>({
    files: PERSONAL,
    read: mustBe(wholeFrom(1), "a whole number above 0", skipped),
    default: () => undefined,
    reportNull: true,
    changeCounts: "reload",
    show: (v) => String(v ?? "no limit"),
  }),
  "workers.maxAcrossReposWhenQuiet": setting<number | undefined>({
    files: PERSONAL,
    read: mustBe(wholeFrom(1), "a whole number above 0", skipped),
    default: () => undefined,
    changeCounts: "reload",
    show: (v) => String(v ?? "off"),
  }),
  holdNewWorkWhenMachineBusy: setting({
    files: PERSONAL,
    read: mustBe(onOff, "true or false", off),
    default: () => false,
    changeCounts: "reload",
  }),
  reposWithoutSandbox: setting<string[]>({
    files: PERSONAL,
    read: folders("the sandbox stays on"),
    default: () => [],
    changeCounts: "reload",
    reachesOrchestrator: true,
  }),
  [ALLOWED_SITES]: setting<string[] | undefined>({
    files: PERSONAL,
    read: sites,
    default: () => undefined,
    changeCounts: "reload",
    reachesOrchestrator: true,
    show: (v) => (v ? v.join(", ") || "none but each agent's own" : "any"),
  }),
  reposWithoutWorkerSandbox: setting<string[]>({
    files: PERSONAL,
    read: folders("the sandbox stays on"),
    default: () => [],
    changeCounts: "reload",
  }),
  "checks.timeoutMinutes": setting({
    files: EITHER,
    read: mustBe(aboveZero, "a number above 0", skipped),
    default: () => 15,
    changeCounts: "reload",
  }),
  "checks.concurrency": setting({
    files: EITHER,
    read: mustBe(wholeFrom(1), "a whole number above 0", skipped),
    default: () => 1,
    changeCounts: "reload",
  }),
  keepAwake: setting({
    files: EITHER,
    read: mustBe(onOff, "true or false", skipped),
    default: () => true,
    changeCounts: "reload",
  }),
  roadmap: setting({
    files: EITHER,
    read: mustBe(text, "a path, as text", skipped),
    default: () => "docs/ROADMAP.md",
    changeCounts: "reload",
  }),
  adr: setting<string | undefined>({
    files: EITHER,
    read: mustBe(text, "a folder, as text", skipped),
    default: () => undefined,
    changeCounts: "reload",
    show: (v) => v ?? "none",
  }),
  pruneTasksAfterDays: setting({
    files: PERSONAL,
    read: mustBe(wholeFrom(0), "a whole number of 0 or more", defaultApplies),
    default: () => 30,
    changeCounts: "reload",
  }),
  "tui.threads": setting<"quiet" | "full">({
    files: PERSONAL,
    read: oneOf(["full", "quiet"], defaultApplies),
    default: () => "quiet",
    changeCounts: "reload",
  }),
  "tui.notify": setting({
    files: PERSONAL,
    read: mustBe(onOff, "true or false", defaultApplies),
    default: () => true,
    changeCounts: "reload",
  }),
  "tui.downloadParsers": setting({
    files: PERSONAL,
    read: mustBe(onOff, "true or false", defaultApplies),
    default: () => false,
    changeCounts: "reload",
  }),
  "tui.icons": setting<Partial<Icons>>({
    files: PERSONAL,
    read: readIcons,
    default: () => ({}),
    changeCounts: "reload",
    show: changes("the built-in icons"),
  }),
  "tui.keys": setting<Partial<Keys>>({
    files: PERSONAL,
    read: readTuiKeys,
    default: () => ({}),
    changeCounts: "reload",
    show: changes("the built-in keys"),
  }),
  editor: setting<string[] | undefined>({
    files: PERSONAL,
    read: mustBe(commandWords, "a command, as text or a list of text", () => "$EDITOR is used"),
    default: ({ editor }) => commandWords(editor),
    defaultFrom: "$EDITOR",
    changeCounts: "now",
    show: (v) => v?.join(" ") ?? "none",
  }),
  "hooks.postMerge": hook("updates your local branch", () => "it's skipped and postMerge falls back to its default"),
  "hooks.taskDone": hook(),
  "hooks.taskBlocked": hook(),
  "hooks.worktreeSetup": hook(),
  "done.checkRetries": setting({
    files: WORKFLOW,
    read: orElse(wholeFrom(0), "a whole number, 0 or above", ({ used }) => `it's ${used}`),
    default: () => 1,
    changeCounts: "reload",
  }),
  "done.criteria": setting<string[]>({
    files: WORKFLOW,
    read: texts("there are none"),
    default: () => [],
    changeCounts: "reload",
  }),
  sharedDocs: setting({
    files: WORKFLOW,
    read: texts("the default is used"),
    default: () => ["GLOSSARY.md"],
    changeCounts: "reload",
  }),
  "done.docsToKeepCurrent": setting<string[]>({
    files: WORKFLOW,
    read: texts("the default is used"),
    default: () => [],
    changeCounts: "reload",
  }),
  // A written list replaces the level's, [] included.
  "owned.alsoEditable": setting<string[]>({
    files: WORKFLOW,
    read: texts("it's empty"),
    default: ({ level }) => level.alsoEditable,
    defaultFrom: "level",
    ifBad: { value: [] },
    changeCounts: "reload",
  }),
} satisfies Record<string, Setting<any>>;

export type SettingName = keyof typeof SETTINGS;
type ValueOf<N extends SettingName> = ReturnType<(typeof SETTINGS)[N]["default"]>;
export const settingNames = Object.keys(SETTINGS) as SettingName[];

const entry = (name: SettingName): Setting<any> => SETTINGS[name];
/** What a file holds for a setting, found by its full name. */
const written = (file: unknown, name: SettingName): unknown =>
  name.split(".").reduce<any>((at, key) => at?.[key], file);
const givenLevel = (given: Given) => ({ ...given, level: given.level ?? autonomyTable.balanced });

export const defaultOf = <N extends SettingName>(name: N, given: Given = {}): ValueOf<N> =>
  entry(name).default(givenLevel(given));

/** What a bad value gives when no other file's stands in. */
function badValue(name: SettingName, given: Given): unknown {
  const { ifBad } = entry(name);
  return typeof ifBad === "object" ? ifBad.value : defaultOf(name, given);
}

/** from: the file the value is in, or where its default comes from. bad: a value given by a bad one that isn't the default. */
export type Source = Layer | "level" | "$EDITOR" | "default" | "bad";

/** The value Orbit uses for a setting and where it came from. stoppedBy: the file whose bad value kept the others from being read. */
export function resolve<N extends SettingName>(
  name: N,
  layers: Layers,
  given: Given = {},
): { value: ValueOf<N>; from: Source; stoppedBy?: Layer } {
  const s = entry(name);
  const fallback = defaultOf(name, given);
  const byDefault = {
    value: fallback,
    from: (s.defaultFrom && fallback !== undefined ? s.defaultFrom : "default") as Source,
  };
  for (const layer of s.files) {
    const raw = written(layers[layer], name);
    if (raw === undefined || (raw === null && !s.nullIsBad)) continue;
    const { value } = s.read(raw, { name, used: undefined, decides: false });
    if (value !== undefined) return { value, from: layer };
    if (s.ifBad === "default") return { ...byDefault, stoppedBy: layer };
    if (s.ifBad) return { value: s.ifBad.value, from: "bad", stoppedBy: layer };
  }
  return byDefault;
}

/** What's wrong with a setting in one file, each as one plain line. Unset and a file that can't set it are fine, and so is null unless the setting reports it. */
export function settingProblems(name: SettingName, layer: Layer, layers: Layers, given: Given = {}): string[] {
  const s = entry(name);
  const raw = written(layers[layer], name);
  if (!s.files.includes(layer) || raw === undefined || (raw === null && !s.reportNull)) return [];
  const { value, from, stoppedBy } = resolve(name, layers, given);
  const instead = s.files.find((l) => l === from && l !== layer);
  return s.read(raw, {
    name,
    used: badValue(name, given),
    decides: stoppedBy === layer,
    ...(instead ? { instead: { value, from: instead } } : {}),
  }).problems;
}

const inFile = (file: string, picks: (s: Setting<any>) => unknown): SettingName[] =>
  settingNames.filter((n) => picks(entry(n)) && entry(n).files.some((l) => FILES[l] === file));
/** The settings that count as soon as a file changes, of those the file may set. */
export const liveIn = (file: string) => inFile(file, (s) => s.changeCounts === "now");
/** Those that count only in the orchestrator's next session. */
export const orchestratorsIn = (file: string) => inFile(file, (s) => s.changeCounts === "orchestrator");
/** Those that count after a reload, but for the orchestrator only in its next session. */
export const reachOrchestrator = (file: string) => inFile(file, (s) => s.reachesOrchestrator);

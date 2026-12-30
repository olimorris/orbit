// The TUI's keys, which tui.keys in the personal config can change by action name. A hint that names one of these keys
// reads it from here when it's drawn, never a letter written by hand.

/** Where a key works. `chat` and `orbit` have the input left, `thread` and `list` are Tasks with nothing typed. */
export type Place = "chat" | "chatInput" | "orbit" | "orbitInput" | "thread" | "reply" | "list";

/** The places you're typing into, where a key that types a character can't be an action's. */
const INPUTS: Place[] = ["chatInput", "orbitInput", "reply"];
const EVERYWHERE: Place[] = ["chat", "orbit", "thread", "list", ...INPUTS];
const PAGING: Place[] = ["chat", "chatInput", "orbitInput", "thread"];

const action = (key: string, ...places: Place[]) => ({ key, places });

export const ACTIONS = {
  nextTab: action("tab", ...EVERYWHERE),
  previousTab: action("shift+tab", ...EVERYWHERE),
  toggleTools: action("ctrl+t", ...EVERYWHERE),
  showKeys: action("?", ...EVERYWHERE.filter((p) => p !== "reply")),
  pasteImage: action("ctrl+v", ...INPUTS),
  toggleTaskList: action("ctrl+r", "chat", "chatInput", "thread", "reply", "list"),
  openCode: action("ctrl+o", "chat", "chatInput"),
  halfPageDown: action("ctrl+d", ...PAGING),
  halfPageUp: action("ctrl+u", ...PAGING),
  pageDown: action("pagedown", ...PAGING),
  pageUp: action("pageup", ...PAGING),
  scrollToTop: action("home", ...PAGING),
  scrollToBottom: action("end", ...PAGING),
  scrollDown: action("j", "chat"),
  scrollUp: action("k", "chat"),
  jumpToTop: action("gg", "chat"),
  jumpToLatest: action("G", "chat"),
  startTyping: action("i", "chat", "orbit"),
  nextTask: action("j", "thread", "list"),
  previousTask: action("k", "thread", "list"),
  openMarked: action("space", "thread"),
  toggleDone: action("ctrl+g", "chat", "chatInput", "thread", "reply", "list"),
  openOrbit: action("l", "thread", "list"),
  toggleQuiet: action("f", "thread"),
  openWalkthrough: action("w", "thread"),
  openReview: action("o", "orbit"),
  openCost: action("c", "thread", "orbit"),
  commentOnLine: action("n", "thread"),
  expandDock: action("x", "thread"),
  approve: action("a", "thread"),
  reject: action("r", "thread"),
  runChecksAgain: action("e", "thread"),
  switchLifecycle: action("s", "thread"),
  openEditor: action("E", "thread"),
  reply: action("i", "thread"),
  orbitLeft: action("h", "orbit"),
  orbitDown: action("j", "orbit"),
  orbitUp: action("k", "orbit"),
  orbitRight: action("l", "orbit"),
};

export type ActionName = keyof typeof ACTIONS;
export type Keys = Record<ActionName, string>;

const NAMES = Object.keys(ACTIONS) as ActionName[];
const isAction = (name: string): name is ActionName => Object.hasOwn(ACTIONS, name);

/**
 * A key as written in its one form: `ctrl+`, `alt+` and `shift+` in that order, then the key, with a capital as
 * `shift+` and its letter. Undefined for anything else.
 */
function parseKey(text: string): string | undefined {
  let rest = text;
  const mods = new Set<string>();
  for (let hit; (hit = /^(ctrl|alt|shift)\+(?=.)/i.exec(rest)); rest = rest.slice(hit[0].length)) {
    const mod = hit[1]!.toLowerCase();
    if (mods.has(mod)) return undefined;
    mods.add(mod);
  }
  if (/^(tab|space|home|end|pageup|pagedown|f([1-9]|1[0-2]))$/i.test(rest)) rest = rest.toLowerCase();
  else if ([...rest].length !== 1 || /[\p{C}\p{Z}]/u.test(rest)) return undefined;
  else if (rest !== rest.toLowerCase()) {
    mods.add("shift");
    rest = rest.toLowerCase();
  }
  return (
    ["ctrl", "alt", "shift"]
      .filter((m) => mods.has(m))
      .map((m) => m + "+")
      .join("") + rest
  );
}

const isFixed = (text: string) =>
  /^((ctrl|alt|shift|cmd|super|meta)\+)*(enter|return|esc|escape|up|down|left|right)$/i.test(text) ||
  ["ctrl+j", "ctrl+c"].includes(parseKey(text) ?? "");

/** The one press that a key written twice, such as `gg`, counts. Undefined for any other. */
const doubled = (text: string) => (/^(\p{L})\1$/u.test(text) ? parseKey([...text][0]!) : undefined);

/** Whether a key types a character into an input. */
export const types = (key: string) => !/(ctrl|alt)\+/.test(key) && /^(shift\+)?(space|.)$/u.test(key);

/** The key an action holds in its places: a doubled letter uses up that letter. */
const held = (value: string) => doubled(value) ?? value;

/** Keys with a fixed job in some places, whatever the actions' keys are. `job` finishes "the fixed key that". */
const FIXED_USES: { key: string; places: Place[]; job: string }[] = [
  { key: "space", places: ["list", "orbit"], job: "opens a task" },
  { key: "/", places: ["thread"], job: "lists a task's commands" },
];

const share = (a: Place[], b: Place[]) => a.some((p) => b.includes(p));

/** An action's key in its one form, or why it can't have this one. */
function readKey(name: ActionName, v: unknown): { key: string } | { why: string } {
  if (typeof v !== "string") return { why: "isn't text" };
  if (isFixed(v)) return { why: "is a fixed key" };
  const key = name === "jumpToTop" && doubled(v) ? v : parseKey(v);
  if (!key) return { why: "isn't a key Orbit knows" };
  if (name === "showKeys") {
    const symbol = /^[\p{P}\p{S}]$/u.test(key) && key !== "/" && key !== "!";
    if (types(key) && !symbol) return { why: "starts a message, so it needs a symbol or a key that types nothing" };
    // toggleDone may have one: it then works only while you're not typing.
  } else if (name !== "toggleDone" && share(ACTIONS[name].places, INPUTS) && types(key))
    return { why: "types into an input, so it needs a key that types nothing" };
  return { key };
}

/** A key as a hint shows it: `G`, `gg`, `ctrl+t`, `PgUp`. */
export function keyText(key: string): string {
  if (doubled(key)) return key;
  const capital = /^shift\+(\p{L})$/u.exec(key)?.[1];
  if (capital) return capital.toUpperCase();
  const words: Record<string, string> = { home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn" };
  return key.replace(/(pageup|pagedown|home|end)$/, (k) => words[k]!);
}

/** Keys shown as one: `ctrl+u/d` says ctrl once, and a key beside itself with shift is `(shift+)tab`. */
export function joinKeys(shown: string[]): string {
  if (shown.length === 2 && shown[1] === "shift+" + shown[0]) return "(shift+)" + shown[0];
  // Only between two plain ctrl keys: `ctrl+shift+d/u` would read as something else.
  const plain = (k: string) => /^ctrl\+[^+]+$/.test(k);
  return shown.map((k, i) => (i && plain(k) && plain(shown[i - 1]!) ? k.slice(5) : k)).join("/");
}

/** A default as you'd write it in tui.keys: `G`, `pageup`. */
const configText = (key: string) => (/^shift\+\p{L}$/u.test(key) ? keyText(key) : key);

/** An action's default in its one form. */
function defaultOf(name: ActionName): string {
  const { key } = ACTIONS[name];
  return doubled(key) ? key : parseKey(key)!;
}

/**
 * tui.keys as written, over the defaults. A bad entry keeps the default, and so does each changed action that clashes,
 * checked with every change applied, so two actions can swap. problems: one plain line for each.
 */
export function readKeys(raw: unknown): { own: Partial<Keys>; problems: string[] } {
  if (raw === undefined || raw === null) return { own: {}, problems: [] };
  if (typeof raw !== "object" || Array.isArray(raw))
    return {
      own: {},
      problems: [
        `tui.keys is ${JSON.stringify(raw)}. It must be an object of action names and keys, so the default keys are used.`,
      ],
    };
  const own: Partial<Keys> = {};
  const written: Partial<Record<ActionName, unknown>> = {};
  const problems: string[] = [];
  const kept = (name: ActionName, v: unknown, why: string) =>
    problems.push(
      `tui.keys.${name} is ${JSON.stringify(v)}, which ${why}. The default ${configText(defaultOf(name))} is used.`,
    );
  for (const [name, v] of Object.entries(raw)) {
    if (!isAction(name)) {
      problems.push(`tui.keys.${name} isn't an action name, so it's skipped. The names are ${NAMES.join(", ")}.`);
      continue;
    }
    const got = readKey(name, v);
    if ("why" in got) kept(name, v, got.why);
    else if (got.key !== defaultOf(name)) {
      own[name] = got.key;
      written[name] = v;
    }
  }
  for (;;) {
    const now = (name: ActionName) => held(own[name] ?? defaultOf(name));
    const clashes = (Object.keys(own) as ActionName[]).flatMap((name) => {
      const { places } = ACTIONS[name];
      const by: string[] = NAMES.filter(
        (other) => other !== name && now(other) === now(name) && share(places, ACTIONS[other].places),
      );
      for (const f of FIXED_USES)
        if (f.key === now(name) && share(places, f.places)) by.push("the fixed key that " + f.job);
      return by.length ? [{ name, by }] : [];
    });
    if (!clashes.length) return { own, problems };
    // All at once, so two actions given the same key both go back.
    for (const { name, by } of clashes) {
      kept(name, written[name], `clashes with ${by.join(" and ")} in the same place`);
      delete own[name];
    }
  }
}

export const DEFAULT_KEYS = Object.fromEntries(NAMES.map((n) => [n, defaultOf(n)])) as Keys;

/** The keys in use, in their one form. run.tsx sets them once at startup, so read them when drawing, never into a module's constant. */
export const keys: Keys = { ...DEFAULT_KEYS };

/** Uses these keys, as readKeys gave them, and the default for every action left out. */
export const setKeys = (own: Partial<Keys> = {}) => void Object.assign(keys, DEFAULT_KEYS, own);

/** The key an action has now, as a hint shows it. */
export const keyOf = (name: ActionName) => keyText(keys[name]);

/** jumpToTop's key: the one to bind, and whether it takes two presses. */
export function jumpKey(): { key: string; twice: boolean } {
  const twice = doubled(keys.jumpToTop);
  return { key: twice ?? keys.jumpToTop, twice: !!twice };
}

/** Whether a key press is this letter's key, with no more and no less held. */
export const isLetterPress = (
  e: { name: string; shift?: boolean; ctrl?: boolean; meta?: boolean; super?: boolean },
  key: string,
) => !e.ctrl && !e.meta && !e.super && (e.shift ? "shift+" : "") + e.name === key;

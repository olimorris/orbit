// Places shared by every open Orbit on this machine (ADR 0060): which tasks have a worker, which checks are running, and
// who's next for each. Only used with workers.maxAcrossRepos or workers.maxAcrossReposWhenQuiet set (ADR 0062).
//
// The state is one small JSON file, replaced whole. Each change is a new file, numbered one above the last, and the
// highest number is the state. A file is written in full under another name, then linked into place, which fails if the
// number is taken. So two Orbits can't both make the same change, there's no lock to leave behind, and an Orbit killed
// part way through a write leaves nothing the others read.

import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, logError } from "../log.ts";

/** A process, told apart from a later one with the same pid by when it started. started is "" when that can't be read. */
type Proc = { pid: number; started: string };
/** A spot in a line. The lowest ticket goes first. limit: how many may hold a place for this one to take one. */
type Spot = { id: string; ticket: number; limit: number };
type Pool = { held: string[]; line: Spot[] };
/**
 * One open Orbit. owner lives as long as its agents do: the supervisor, when there is one. runner is the reloadable part
 * (ADR 0019). Tasks keep their places while the owner lives. Checks and spots in line count only while the runner does.
 * rev: a new ID for each write, so the writer can tell that its change is in the state. lastStart: when it last started a
 * task, in ms since 1970. Only with workers.maxAcrossReposWhenQuiet set.
 */
type Orbit = { repo: string; owner: Proc; runner: Proc; rev: string; tasks: Pool; checks: Pool; lastStart?: number };
type State = { version: number; orbits: Record<string, Orbit> };

/** Where the shared state is kept, under the home folder. */
export const placesDir = (home: string) => join(home, ".config/orbit/places");

/** How many past files are kept, so an Orbit that listed them a moment ago can still tell it's behind. */
const KEEP = 10;
/** A temp file older than this was left by an Orbit that was killed. */
const TMP_MS = 60_000;
/** How long a look at when the other processes started is good for. */
const LOOK_MS = 2_000;
/** The wait before a change that couldn't be saved is tried again. */
const RETRY_MS = 1_000;
/** How long after any task starts before an extra one may, so its load shows in the machine's readings first. */
export const START_GAP_MS = 2 * 60_000;
/** This Orbit's one spot in the line for workers. */
const WORKER = "worker";

const procKey = (p: Proc) => `${p.pid} ${p.started}`;
const codeOf = (e: unknown) => (e as { code?: string }).code;
const empty = (): Pool => ({ held: [], line: [] });

const isProc = (p: any): p is Proc => Number.isInteger(p?.pid) && p.pid > 0 && typeof p.started === "string";
const isPlaces = (p: any): p is Pool =>
  Array.isArray(p?.held) &&
  Array.isArray(p.line) &&
  p.line.every((s: any) => typeof s?.id === "string" && typeof s.ticket === "number" && typeof s.limit === "number");
const isOrbit = (o: any): o is Orbit =>
  typeof o?.repo === "string" &&
  isProc(o.owner) &&
  isProc(o.runner) &&
  isPlaces(o.tasks) &&
  isPlaces(o.checks) &&
  (o.lastStart === undefined || typeof o.lastStart === "number");

const exists = (pid: number) => {
  // EPERM means it exists but isn't ours to signal.
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return codeOf(e) === "EPERM";
  }
};

/** When each process started. One that's gone, or that has exited and not been cleared away, is left out. Undefined when it can't be read. */
async function startTimes(pids: number[]): Promise<Map<number, string> | undefined> {
  const found = new Map<number, string>();
  try {
    if (process.platform === "linux") {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      for (const pid of pids) {
        let stat: string;
        try {
          stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        } catch (e) {
          if (codeOf(e) === "ENOENT" || codeOf(e) === "ESRCH") continue;
          throw e;
        }
        // The name before the last ")" can hold spaces. After it come the state, then 18 fields, then the start time.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[0] !== "Z") found.set(pid, `${boot} ${fields[19]}`);
      }
      return found;
    }
    const p = Bun.spawn(["ps", "-o", "pid=,stat=,lstart=", "-p", pids.join(",")], {
      env: { PATH: process.env.PATH ?? "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(p.stdout).text();
    // It exits 1 when a process is gone, and says nothing when none is left.
    if ((await p.exited) > 1) return undefined;
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (m && !m[2]!.startsWith("Z")) found.set(Number(m[1]), m[3]!);
    }
    return found;
  } catch (e) {
    logError("engine", "read_start_times", e);
    return undefined;
  }
}

/** This Orbit's part in the shared places. Every change is made at once, so nothing else in this process runs part way through one. */
export class Places {
  private mine: Orbit;
  /** Processes found to be gone. A pid with its start time never comes back. */
  private gone = new Set<string>();
  private looked?: { at: number; started: Map<number, string> };
  private retry?: ReturnType<typeof setTimeout>;
  /** Set while the last change couldn't be saved, so it's logged once. */
  private unsaved = false;
  /** Set once this Orbit has given its places back. It takes no more. */
  closed = false;

  /** max: workers.maxAcrossRepos. ceiling: workers.maxAcrossReposWhenQuiet. */
  private constructor(
    private dir: string,
    private key: string,
    repo: string,
    owner: Proc,
    runner: Proc,
    readonly max: number | undefined,
    private ceiling: number | undefined,
    private gap: number,
  ) {
    this.mine = { repo, owner, runner, rev: "", tasks: empty(), checks: empty() };
  }

  /**
   * Joins the other Orbits, writing nothing yet. owner: the process this Orbit's agents live as long as, the supervisor's
   * under one. After a reload, the tasks' places, the spot in line for a worker and the last start are still there. Checks
   * aren't. With no max, places are only counted, for extra tasks. startGap: only tests set it.
   */
  static async open(o: {
    home: string;
    repo: string;
    max?: number;
    maxAcrossReposWhenQuiet?: number;
    owner?: number;
    startGap?: number;
  }): Promise<Places> {
    const pid = o.owner ?? process.pid;
    const started = await startTimes([pid, process.pid]);
    const proc = (n: number): Proc => ({ pid: n, started: started?.get(n) ?? "" });
    const owner = proc(pid);
    const places = new Places(
      placesDir(o.home),
      `${procKey(owner)} ${o.repo}`,
      o.repo,
      owner,
      proc(process.pid),
      o.max,
      o.maxAcrossReposWhenQuiet,
      o.startGap ?? START_GAP_MS,
    );
    // A folder that can't be read is reported when the queue first asks for a place.
    try {
      const before = places.read().orbits[places.key];
      if (before) places.mine.tasks = o.max === undefined ? { held: before.tasks.held, line: [] } : before.tasks;
      if (before?.lastStart !== undefined && o.maxAcrossReposWhenQuiet) places.mine.lastStart = before.lastStart;
    } catch (e) {
      logError("engine", "read_places", e);
    }
    return places;
  }

  /** Finds the Orbits that are gone, so their places count no more. Call it before asking for a place. */
  async refresh(): Promise<void> {
    if (this.closed) return;
    const own = [procKey(this.mine.owner), procKey(this.mine.runner)];
    const running = Object.values(this.read().orbits)
      .flatMap((o) => [o.owner, o.runner])
      .filter((p) => {
        if (own.includes(procKey(p)) || this.gone.has(procKey(p))) return false;
        if (!exists(p.pid)) this.gone.add(procKey(p));
        return !this.gone.has(procKey(p));
      });
    /** Whether the process with this pid is still the one that joined. With no start time saved, any is. */
    const same = (p: Proc, started: Map<number, string>) =>
      started.has(p.pid) && (p.started === "" || started.get(p.pid) === p.started);
    if (
      !running.length ||
      (this.looked && Date.now() - this.looked.at < LOOK_MS && running.every((p) => same(p, this.looked!.started)))
    )
      return;
    // Only a look taken after the state was read can say one is gone. An older one may be from before its process started.
    const started = await startTimes([...new Set(running.map((p) => p.pid))]);
    // Not known, so each is taken to be the process it was.
    if (!started) return;
    this.looked = { at: Date.now(), started };
    for (const p of running) if (!same(p, started)) this.gone.add(procKey(p));
  }

  /**
   * Takes a place for a task that's about to start. True when it has one, or had one already. Otherwise this Orbit is in
   * line for a worker, behind those that asked before it. It has one spot, whatever the number of its tasks, and goes to
   * the back once it's served. With no max, a task always has one, even when it can't be saved.
   */
  take(task: string): boolean {
    if (this.max === undefined) {
      this.put([task], true);
      return true;
    }
    return this.ask("tasks", task, WORKER, this.max);
  }

  /**
   * Takes a place for an extra task, past the normal limits. Only while fewer than the ceiling are held, nothing has
   * started for a while, and no other Orbit is in line for the normal place it would use up. It never joins the line, and
   * this Orbit's spot there stays as it was. Throws when it can't be saved.
   */
  takeExtra(task: string): boolean {
    if (this.closed) return false;
    return this.change((m, others) => {
      if (!this.fitsExtra(m, others, task)) return false;
      if (!m.tasks.held.includes(task)) m.tasks.held.push(task);
      this.started(m);
      return true;
    });
  }

  /** Whether an extra task could take a place now. Finds the Orbits that are gone first. */
  async freeExtra(): Promise<boolean> {
    if (this.closed) return false;
    await this.refresh();
    return this.fitsExtra(this.mine, this.others(this.read()));
  }

  private fitsExtra(m: Orbit, others: Orbit[], task?: string): boolean {
    const held =
      [m, ...others].reduce((n, o) => n + o.tasks.held.length, 0) - (task && m.tasks.held.includes(task) ? 1 : 0);
    if (this.ceiling === undefined || held >= this.ceiling) return false;
    // One that's further ahead than the wait is from before the clock was set back, so it doesn't count.
    if ([m, ...others].some((o) => o.lastStart !== undefined && Math.abs(Date.now() - o.lastStart) < this.gap))
      return false;
    const line = others
      .filter((o) => !this.gone.has(procKey(o.runner)))
      .flatMap((o) => o.tasks.line)
      .sort((a, b) => a.ticket - b.ticket);
    // Each one in line has no normal place to take anyway, or can still take one after this.
    return line.every((s, i) => held >= s.limit || held + i + 1 < s.limit);
  }

  private started(m: Orbit) {
    if (this.ceiling !== undefined) m.lastStart = Date.now();
  }

  /** Whether a task has a place. */
  has(task: string): boolean {
    return this.mine.tasks.held.includes(task);
  }

  /** Gives tasks their places, whatever the limit. starting: they start work now, rather than carry on. */
  put(tasks: string[], starting = false) {
    this.settle((m) => {
      m.tasks.held = [...new Set([...m.tasks.held, ...tasks])];
      if (starting) this.started(m);
    });
  }

  give(task: string) {
    this.settle((m) => {
      m.tasks.held = m.tasks.held.filter((t) => t !== task);
    });
  }

  /** These tasks have a worker, and no others: any other place goes back. */
  hold(tasks: Iterable<string>) {
    const held = [...tasks];
    this.settle((m) => {
      m.tasks.held = held;
    });
  }

  /** Whether a task could take a place now. Finds the Orbits that are gone first. */
  async free(): Promise<boolean> {
    if (this.closed) return false;
    await this.refresh();
    return this.max === undefined || this.fits("tasks", WORKER, this.max, this.others(this.read()));
  }

  /** This Orbit has nothing to start, so it leaves the line for a worker. */
  leave() {
    this.settle((m) => {
      m.tasks.line = [];
    });
  }

  /** Takes a check slot, or a spot in line for one. limit: this Orbit's checks.concurrency. */
  takeCheck(id: string, limit: number): boolean {
    return this.ask("checks", id, id, limit);
  }

  /** Gives back a check's slot, or its spot in line. */
  giveCheck(id: string) {
    this.settle((m) => {
      m.checks.held = m.checks.held.filter((c) => c !== id);
      m.checks.line = m.checks.line.filter((s) => s.id !== id);
    });
  }

  /** This Orbit is stopping. keepTasks: a reload, so its tasks keep their places, and it keeps its spot in line for a worker. */
  close(keepTasks = false) {
    if (keepTasks)
      this.settle((m) => {
        m.checks = empty();
      });
    else this.settle(() => undefined, true);
    this.closed = true;
    clearTimeout(this.retry);
  }

  private ask(kind: "tasks" | "checks", id: string, spot: string, limit: number): boolean {
    if (this.closed) return false;
    const before = this.mine[kind].line.length;
    const got = this.change((m, others) => {
      const own = m[kind];
      if (own.held.includes(id)) {
        if (kind === "tasks") this.started(m);
        return true;
      }
      if (this.fits(kind, spot, limit, others, m)) {
        own.held.push(id);
        own.line = own.line.filter((s) => s.id !== spot);
        if (kind === "tasks") this.started(m);
        return true;
      }
      const has = own.line.find((s) => s.id === spot);
      if (has) has.limit = limit;
      // One above every ticket out, so it goes after them.
      else
        own.line.push({
          id: spot,
          ticket: 1 + Math.max(0, ...[m, ...others].flatMap((o) => o[kind].line.map((s) => s.ticket))),
          limit,
        });
      return false;
    });
    if (kind === "tasks" && !got && this.mine[kind].line.length > before)
      log("engine", "place_wait", { max: limit }, id);
    return got;
  }

  /**
   * Whether this spot, or a new one at the back, may take a place. It may when every spot ahead could still take one after
   * it. So one ahead whose Orbit has a lower limit holds up the rest, or they could pass it for ever.
   */
  private fits(kind: "tasks" | "checks", spot: string, limit: number, others: Orbit[], m = this.mine): boolean {
    const runs = (o: Orbit) => o === m || !this.gone.has(procKey(o.runner));
    const all = [m, ...others];
    const used = all.filter((o) => kind === "tasks" || runs(o)).reduce((n, o) => n + o[kind].held.length, 0);
    const own = m[kind].line.find((s) => s.id === spot);
    const ahead = all
      .filter(runs)
      .flatMap((o) => o[kind].line)
      .filter((s) => s !== own && (!own || s.ticket < own.ticket))
      .sort((a, b) => a.ticket - b.ticket);
    return used + ahead.length < limit && ahead.every((s, i) => used + i + 1 < s.limit);
  }

  private others(state: State): Orbit[] {
    return Object.entries(state.orbits).flatMap(([key, o]) =>
      key === this.key || this.gone.has(procKey(o.owner)) ? [] : [o],
    );
  }

  /**
   * Makes a change to this Orbit's entry, given the others that are still open. fn can run more than once, each time on
   * a fresh copy, until its change is the next one. remove: the entry goes.
   */
  private change<T>(fn: (mine: Orbit, others: Orbit[]) => T, remove = false): T {
    for (let tries = 0; tries < 1000; tries++) {
      const state = this.read();
      const others = this.others(state);
      const mine = structuredClone(this.mine);
      const out = fn(mine, others);
      const saved = state.orbits[this.key];
      const bare = (o: Orbit) => JSON.stringify({ ...o, rev: "" });
      const idle =
        !mine.tasks.held.length && !mine.tasks.line.length && !mine.checks.held.length && !mine.checks.line.length;
      // Nothing to say that isn't there already.
      if (saved ? !remove && bare(saved) === bare(mine) : remove || idle) {
        this.mine = mine;
        return out;
      }
      mine.rev = randomUUID();
      const orbits = Object.fromEntries(
        Object.entries(state.orbits).filter(([key, o]) => key !== this.key && others.includes(o)),
      );
      if (!remove) orbits[this.key] = mine;
      if (!this.write(state.version + 1, orbits)) continue;
      // Orbits that raced ahead may have cleared this number away, so it was free though the state had moved on.
      const now = this.read().orbits[this.key];
      if (remove ? now : now?.rev !== mine.rev) continue;
      this.mine = mine;
      return out;
    }
    throw new Error(`Orbit couldn't change the shared places in ${this.dir}.`);
  }

  /** A change that can't be refused, so it never throws. One that can't be saved counts here, and is tried again. */
  private settle(fn: (mine: Orbit) => void, remove = false) {
    if (this.closed) return;
    try {
      this.change(fn, remove);
      this.unsaved = false;
    } catch (e) {
      if (!this.unsaved) logError("engine", "save_places", e);
      this.unsaved = true;
      fn(this.mine);
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.settle(() => {}), RETRY_MS);
    }
  }

  private files(): string[] {
    try {
      return readdirSync(this.dir);
    } catch (e) {
      if (codeOf(e) === "ENOENT") return [];
      throw e;
    }
  }

  private read(): State {
    for (let tries = 0; tries < 1000; tries++) {
      const version = this.files().reduce((n, f) => (/^\d+\.json$/.test(f) ? Math.max(n, parseInt(f, 10)) : n), 0);
      if (!version) return { version, orbits: {} };
      let text: string;
      // Cleared away since it was listed, so there are newer ones.
      try {
        text = readFileSync(join(this.dir, `${version}.json`), "utf8");
      } catch (e) {
        if (codeOf(e) === "ENOENT") continue;
        throw e;
      }
      let raw: any;
      // Only a power cut or an edit by hand leaves one that doesn't parse. Each open Orbit puts its own entry back with its next change.
      try {
        raw = JSON.parse(text)?.orbits;
      } catch {}
      return {
        version,
        orbits: Object.fromEntries(
          Object.entries(raw && typeof raw === "object" ? raw : {}).filter((e): e is [string, Orbit] => isOrbit(e[1])),
        ),
      };
    }
    throw new Error(`Orbit couldn't read the shared places in ${this.dir}.`);
  }

  /** Adds the state with this number. False when another Orbit got there first. */
  private write(version: number, orbits: Record<string, Orbit>): boolean {
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, `${process.pid}-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify({ orbits }, null, 2) + "\n");
      linkSync(tmp, join(this.dir, `${version}.json`));
    } catch (e) {
      // ENOENT: the folder was deleted, or this process slept so long that its temp file was cleared away.
      if (codeOf(e) === "EEXIST" || codeOf(e) === "ENOENT") return false;
      throw e;
    } finally {
      this.remove(tmp);
    }
    for (const f of this.files()) {
      if (/^\d+\.json$/.test(f) ? parseInt(f, 10) <= version - KEEP : f.endsWith(".tmp") && this.isOld(f))
        this.remove(join(this.dir, f));
    }
    return true;
  }

  private isOld(file: string): boolean {
    try {
      return Date.now() - statSync(join(this.dir, file)).mtimeMs > TMP_MS;
    } catch {
      return false;
    }
  }

  private remove(path: string) {
    try {
      unlinkSync(path);
    } catch (e) {
      if (codeOf(e) !== "ENOENT") logError("engine", "remove_places_file", e);
    }
  }
}

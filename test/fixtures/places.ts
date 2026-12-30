// A process of its own that shares places, for test/places.test.ts. Run with bun: places.ts <command> <options as JSON>.
import { appendFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Places } from "../../src/tasks/places.ts";

export type Options = {
  home: string;
  repo: string;
  max: number;
  /** race: how many times it takes a place and a check slot, the folder where what's held shows, and the file that starts it. */
  times?: number;
  held?: string;
  go?: string;
  /** hold: the pid it goes by is its parent's, as under a supervisor. */
  supervised?: boolean;
};

const [command, json] = process.argv.slice(2);
if (import.meta.main) {
  const o = JSON.parse(json!) as Options;
  if (command === "supervise") {
    const child = Bun.spawn([process.execPath, import.meta.path, "hold", JSON.stringify({ ...o, supervised: true })], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    console.log(`child ${child.pid}`);
    await child.exited;
  } else {
    const places = await Places.open({
      home: o.home,
      repo: o.repo,
      max: o.max,
      owner: o.supervised ? process.ppid : process.pid,
    });
    if (command === "hold") {
      await places.refresh();
      // In line too, once the place and the slot are its own.
      const got = [places.take("T1"), places.takeCheck("c1", 1), places.take("T2"), places.takeCheck("c2", 1)];
      console.log(`held ${got.join(" ")}`);
      await Bun.sleep(600_000);
    }
    if (command === "churn") {
      console.log("churning");
      for (let n = 0; ; n++) {
        places.put([`T${n}`]);
        places.hold([]);
        if (n % 20 === 0) await Bun.sleep(0);
      }
    }
    if (command === "race") {
      while (!existsSync(o.go!)) await Bun.sleep(1);
      const name = String(process.pid);
      const run = async (kind: "task" | "check", take: () => boolean, give: () => void) => {
        for (let n = 0; n < o.times!; n++) {
          while (!take()) {
            await Bun.sleep(1 + Math.random() * 4);
            await places.refresh();
          }
          const mark = join(o.held!, `${kind}-${name}`);
          writeFileSync(mark, "");
          const now = readdirSync(o.held!).filter((f) => f.startsWith(kind)).length;
          appendFileSync(join(o.held!, "seen"), `${kind} ${now}\n`);
          await Bun.sleep(Math.random() * 4);
          rmSync(mark);
          give();
        }
      };
      await Promise.all([
        run(
          "task",
          () => places.take("T1"),
          () => places.give("T1"),
        ),
        run(
          "check",
          () => places.takeCheck("c", 1),
          () => places.giveCheck("c"),
        ),
      ]);
      places.close();
    }
  }
}

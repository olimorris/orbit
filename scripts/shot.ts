#!/usr/bin/env bun
// Screenshots the TUI, so an agent can see a change the way the user would.
// It runs Orbit in a hidden Rex session, presses keys, captures the screen with its colours and has headless Chrome turn it into a PNG.
//
//   bun run shot                                  the demo at 130x36, saved to .orbit/shots/shot.png
//   bun run shot --heavy                          the worst case (orbit --demo heavy)
//   bun run shot --keys "tab j a"                 press keys first (Rex key names: tab, enter, ctrl+c, left)
//   bun run shot --keys "type:hello enter wait:2000"
//   bun run shot --size 100x30 --light --out /tmp/x.png
//   bun run shot --scale 2                        twice the pixels, for high-density screens (the default is 1)
//   bun run shot --name "thread folded" --size 130x36 --out $TMPDIR/a.png   also writes a.png.json: { name, size }
//   bun run shot -- bin/orbit                   run something else (the default is bin/orbit --demo)
//
// Needs Rex and Google Chrome. Set CHROME to use another Chrome or Chromium binary.
import { $ } from "bun";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const flags = dash < 0 ? argv : argv.slice(0, dash);
const command =
  dash < 0
    ? [join(root, "bin/orbit"), "--demo", ...(flags.includes("--heavy") ? ["heavy"] : [])]
    : argv.slice(dash + 1);
const flag = (name: string) => {
  const i = flags.indexOf(name);
  return i < 0 ? undefined : flags[i + 1];
};

const [columns, rows] = (flag("--size") ?? "130x36").split("x").map(Number) as [number, number];
const keys = (flag("--keys") ?? "").split(" ").filter(Boolean);
const settle = Number(flag("--wait") ?? 2500);
const light = flags.includes("--light");
const scale = flag("--scale");
const out = resolve(flag("--out") ?? join(root, ".orbit/shots/shot.png"));
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const theme = light
  ? { background: "#fafafa", foreground: "#1f2328", scheme: "light" }
  : { background: "#1e1f2e", foreground: "#e6e6e6", scheme: "dark" };

const label = `orbit-shot-${process.pid}`;
const made = await $`rex new ${label} --json -c ${process.cwd()} -- ${command}`.json();
const block = made.initial_windows[0].block_ids[0];
const call = (method: string, args: object) =>
  $`rex api call -s ${label} ${method} ${JSON.stringify({ block_id: block, args })}`.quiet();
try {
  await call("com.superlogical.terminal.set_theme", theme);
  await call("com.superlogical.terminal.resize", { columns, rows });
  await Bun.sleep(settle);
  for (const key of keys) {
    if (key.startsWith("wait:")) await Bun.sleep(Number(key.slice(5)));
    else if (key.startsWith("type:")) await $`rex send -s ${label} ${key.slice(5)}`.quiet();
    else await $`rex send-key -s ${label} ${key}`.quiet();
    await Bun.sleep(300);
  }
  await Bun.sleep(500);
  const screen = await $`rex capture -s ${label} --format=html`.text();
  const page = join(dirname(out), "shot.html");
  await mkdir(dirname(out), { recursive: true });
  await Bun.write(
    page,
    `<html><body style="margin:0;padding:12px;background:${theme.background};color:${theme.foreground};font-size:14px;line-height:1.25">${screen.replace("font-family: monospace;", "font-family: Menlo, monospace;")}</body></html>`,
  );
  const size = `${Math.ceil(columns * 8.45) + 24},${Math.ceil(rows * 17.5) + 24}`;
  await $`${chrome} --headless=new --disable-gpu --hide-scrollbars ${scale ? [`--force-device-scale-factor=${scale}`] : []} --window-size=${size} --screenshot=${out} file://${page}`.quiet();
  // The sidecar names the shot for the thread and the PR. Without --name, the file's base name does.
  await Bun.write(
    out + ".json",
    JSON.stringify({ name: flag("--name") ?? basename(out, ".png"), size: `${columns}x${rows}` }),
  );
  console.log(out);
} finally {
  await $`rex kill ${label}`.quiet().nothrow();
}

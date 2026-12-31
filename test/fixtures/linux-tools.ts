// Stands in for the programs srt starts on Linux, so a test runs the real srt with nothing held. It's told which by its name:
// `socat` bridges a Unix socket to srt's proxy for real, and `bwrap` starts nothing. It writes its arguments to $ARGS_OUT, and
// with $ASK_PORTS it asks for each of those ports through srt's proxy, as linux-relay.mjs does inside, and writes the answers.
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { basename } from "node:path";

const [name, ...args] = process.argv.slice(2);
if (basename(name!) === "socat") {
  const [, path] = /^UNIX-LISTEN:([^,]+)/.exec(args.find((a) => a.startsWith("UNIX-LISTEN:")) ?? "") ?? [];
  const [, port] = /^TCP:localhost:(\d+)/.exec(args.find((a) => a.startsWith("TCP:")) ?? "") ?? [];
  createServer((c) => {
    const up = connect(Number(port), "localhost");
    c.pipe(up).pipe(c);
    for (const s of [c, up])
      s.on("error", () => {
        c.destroy();
        up.destroy();
      });
  }).listen(path);
} else if (args[0] !== "--version") {
  // A long command's mounts come in a file.
  const at = args.indexOf("--args");
  const all =
    at < 0
      ? args
      : [...args.slice(0, at), ...readFileSync(Number(args[at + 1]), "utf8").split("\0"), ...args.slice(at + 2)];
  writeFileSync(process.env.ARGS_OUT!, JSON.stringify({ args: all, inFile: at >= 0 }));
  const bridge = all.find((a) => /claude-http-\w+\.sock$/.test(a))!;
  const ask = (port: string) =>
    new Promise<string>((resolve) => {
      let said = "";
      const c = connect(bridge, () => c.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`));
      c.on("data", (d) => {
        // Not HTTP, so a proxy that looks inside would refuse it.
        if (!said && String(d).startsWith("HTTP/1.1 200")) c.write("\x00ping");
        said += d;
        if (said.endsWith("pong")) c.end();
      });
      c.on("close", () => resolve(said));
      c.on("error", () => resolve(said || "refused"));
      setTimeout(() => c.destroy(), 3000);
    });
  if (process.env.ASK_PORTS)
    writeFileSync(
      `${process.env.ARGS_OUT}.ports`,
      JSON.stringify(await Promise.all(process.env.ASK_PORTS.split(",").map(ask))),
    );
}

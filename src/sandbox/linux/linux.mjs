// Two things srt can't do on Linux (ADR 0084). Orbit loads this into srt with node's --import, for every session and check
// there. It reads srt's own policy file, and mounts.json beside it when there's a build. It's plain JavaScript because node
// runs it. If srt has moved what it needs, it throws or adds nothing, and what it would have opened stays shut.
//
// 1. Ports. The sandbox has a network of its own, so nothing in it reaches this machine. linux-relay.mjs listens inside and
//    asks srt's proxy for `localhost:<port>`. That's answered here, for the ports in the policy's allowLocalPorts and no other.
// 2. A build's own files. The task's worktree is in `.orbit/`, which is hidden. srt mounts what a build may write there first,
//    and then the whole worktree over it to read, so nothing can be written. This mounts them again after it. What the policy
//    shuts is mounted later still, so it stays shut.
import child from "node:child_process";
import fs, { readFileSync, realpathSync } from "node:fs";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** The text with these mounts right after the one of the worktree, wherever that is said exactly once. words: how the text says a list. */
export function withMounts(text, { cwd, paths }, words) {
  const parts = text.split(words(["--ro-bind", cwd, cwd]));
  if (parts.length !== 2 || !paths.length) return text;
  return parts[0] + words([["--ro-bind", cwd, cwd], ...paths.map((p) => ["--bind", p, p])].flat()) + parts[1];
}

/** Joins a tunnel to a port of this machine. */
function tunnel(socket, head, port, hosts) {
  const up = connect({ host: hosts[0], port, allowHalfOpen: true });
  let open = false;
  up.once("connect", () => {
    open = true;
    socket.allowHalfOpen = true;
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => {
    if (open) return socket.destroy();
    if (hosts.length > 1 && !socket.destroyed) return tunnel(socket, head, port, hosts.slice(1));
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  socket.on("error", () => up.destroy());
  socket.on("close", () => up.destroy());
  up.on("close", () => open && socket.destroy());
}

/** Answers a request for a tunnel to one of these ports. Any other is srt's to answer. */
export function answersPorts(ports) {
  const { emit } = Server.prototype;
  Server.prototype.emit = function (event, ...args) {
    const port = event === "connect" ? Number(/^localhost:(\d+)$/.exec(args[0].url ?? "")?.[1]) : NaN;
    if (!ports.includes(port)) return emit.call(this, event, ...args);
    tunnel(args[1], args[2], port, ["127.0.0.1", "::1"]);
    return true;
  };
}

const settings = process.argv.indexOf("--settings");
if (settings > 0) {
  const file = process.argv[settings + 1];
  answersPorts(JSON.parse(readFileSync(file, "utf8")).network.allowLocalPorts);
  const mounts = join(dirname(file), "mounts.json");
  if (fs.existsSync(mounts)) {
    const build = JSON.parse(readFileSync(mounts, "utf8"));
    const { quote } = await import(
      pathToFileURL(join(dirname(realpathSync(process.argv[1])), "utils/shell-quote.js")).href
    );
    const { spawn } = child,
      { writeFileSync } = fs;
    child.spawn = (command, ...rest) =>
      spawn(
        typeof command === "string" ? withMounts(command, build, (words) => ` ${quote(words)} `) : command,
        ...rest,
      );
    // A command that's too long for one argument has its mounts in a file with no name, each word ended by a NUL.
    fs.writeFileSync = (to, text, ...rest) =>
      writeFileSync(
        to,
        typeof to === "number" && typeof text === "string"
          ? withMounts(text, build, (words) => words.map((w) => `${w}\0`).join(""))
          : text,
        ...rest,
      );
    syncBuiltinESMExports();
  }
}

// Runs inside the sandbox on Linux, around a session's command: `node linux-relay.mjs <port,port> <command...>`. It listens on
// each port and passes what comes to srt's proxy, which linux.mjs answers outside. The command starts once it listens, and
// when it ends, this does, with the same exit code. It opens nothing: a port that isn't in the policy is refused outside.
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

/** Where srt's proxy is inside the sandbox. */
const PROXY = Number(process.env.ORBIT_RELAY_PROXY ?? 3128);

/** Passes one connection on. Its first bytes wait for the proxy's answer. */
export function relay(socket, port, proxy = PROXY) {
  const up = connect({ host: "127.0.0.1", port: proxy, allowHalfOpen: true });
  let answer = Buffer.alloc(0);
  const onData = (chunk) => {
    answer = Buffer.concat([answer, chunk]);
    const end = answer.indexOf("\r\n\r\n");
    if (end < 0) return answer.length > 8192 ? up.destroy() : undefined;
    up.off("data", onData);
    if (!/^HTTP\/1\.[01] 200 /.test(answer.toString("latin1", 0, 16))) return up.destroy();
    const rest = answer.subarray(end + 4);
    if (rest.length) socket.write(rest);
    up.pipe(socket);
    socket.pipe(up);
  };
  up.on("data", onData);
  up.once("connect", () => up.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`));
  for (const [one, other] of [
    [up, socket],
    [socket, up],
  ]) {
    one.on("error", () => other.destroy());
    one.on("close", () => other.destroy());
  }
}

const listen = (port, host) =>
  new Promise((resolve) => {
    const server = createServer({ allowHalfOpen: true, pauseOnConnect: false }, (socket) => relay(socket, port));
    server.once("error", (e) => {
      // A machine with no IPv6 has no ::1, and needs none.
      if (host === "127.0.0.1") console.error(`Orbit's relay can't listen on port ${port}: ${e.code}`);
      resolve();
    });
    server.listen({ port, host }, resolve);
  });

if (import.meta.main ?? process.argv[1]?.endsWith("linux-relay.mjs")) {
  const [ports, command, ...args] = process.argv.slice(2);
  await Promise.all(ports.split(",").flatMap((p) => ["127.0.0.1", "::1"].map((host) => listen(Number(p), host))));
  const child = spawn(command, args, { stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (e) => {
    console.error(`${command} didn't start: ${e.message}`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}

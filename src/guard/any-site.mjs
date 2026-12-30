// Lets a sandboxed session reach any site. srt takes "any site" only as a callback, and its command line has no option for
// one, so Orbit loads this file with `node --import` in front of srt's own cli.js (ADR 0074). It's plain JavaScript because
// node runs it. If srt has moved what it needs, it throws, and srt then runs nothing.
import { realpathSync } from "node:fs";
import { Server } from "node:http";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// The files cli.js itself loads, so the manager changed here is the one it starts.
const dist = dirname(realpathSync(process.argv[1]));
const from = (file) => import(pathToFileURL(join(dist, file)).href);
const [
  { SandboxManager },
  { createResolvedAddressGuard },
  { isLoopbackName },
  { canonicalizeHost },
  { closeAfterFlush },
] = await Promise.all(
  [
    "index.js",
    "sandbox/resolved-address-guard.js",
    "sandbox/address.js",
    "sandbox/parent-proxy.js",
    "sandbox/tls-terminate-proxy.js",
  ].map(from),
);

const guard = createResolvedAddressGuard();
const { initialize } = SandboxManager;
for (const needed of [initialize, guard.permits, isLoopbackName, canonicalizeHost, closeAfterFlush])
  if (typeof needed !== "function") throw new Error("srt doesn't have what Orbit needs to open every site");

/**
 * srt checks where a site's name leads, but not an address it's given or `localhost`: it takes a yes to those as meant. So
 * they get the same check here, or a script could reach every port on this machine through srt's proxy.
 */
const anySite = async ({ host, port }) => {
  const at = canonicalizeHost(host);
  if (!at || isLoopbackName(at)) return false;
  return isIP(at) ? guard.permits("an address", at, port) : true;
};
SandboxManager.initialize = (config, _ask, ...rest) => initialize(config, anySite, ...rest);

/**
 * When a site closes its connection after a page, srt's proxy drops what it hasn't passed on yet, so the page arrives cut
 * short. GitHub does this. srt's own `closeAfterFlush` sends the rest first, and gives up on a client that stops reading.
 */
const { emit } = Server.prototype;
Server.prototype.emit = function (event, ...args) {
  if (event === "connect") {
    const socket = args[1],
      { destroy } = socket;
    socket.destroy = (error) => {
      socket.destroy = destroy;
      if (error || !socket.writableEnded || socket.writableFinished) return socket.destroy(error);
      closeAfterFlush(socket, () => {});
      return socket;
    };
  }
  return emit.call(this, event, ...args);
};

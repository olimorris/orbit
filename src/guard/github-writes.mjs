// Lets GraphQL queries through the rule that refuses writes to GitHub (ADR 0076). The policy file has that rule, and srt
// takes the callback that judges a request's body only through its API. So Orbit loads this file with `node --import` in
// front of srt's own cli.js, as it does any-site.mjs. Without the callback srt refuses every GraphQL request.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { onlyReads } from "./github-query.mjs";

// The file cli.js itself loads, so the manager changed here is the one it starts.
const { SandboxManager } = await import(pathToFileURL(join(dirname(realpathSync(process.argv[1])), "index.js")).href);
const { initialize } = SandboxManager;
if (typeof initialize !== "function")
  throw new Error("srt doesn't have what Orbit needs to tell a read of GitHub from a write");

const holds = (when, request) => when === "it only reads" && onlyReads(request);
SandboxManager.initialize = (config, ...rest) =>
  initialize({ ...config, network: { ...config.network, ruleCallbacks: { holds } } }, ...rest);

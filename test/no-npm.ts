import { realGh } from "../src/gh-login.ts";
import { machine } from "../src/sandbox/sandbox.ts";

/** What no test may reach by accident. A test that starts Orbit as a separate process preloads this file into it too. */

// The machine's own sandbox: on a Mac or on Linux, srt would run for each fake reviewer. So it's neither. A test that wants one uses test/fixtures/srt.ts.
Object.assign(machine, { platform: "none", path: "", root: "/nowhere" });

// The user's own gh login: Orbit has gh renew it as it starts. A test of that passes a fake gh.
realGh.command = undefined;

// Every request to npm fails, so no test looks up a real adapter version or installs one. Everything else goes through.
const real = globalThis.fetch;
globalThis.fetch = Object.assign(
  (...args: Parameters<typeof fetch>) => {
    const url = args[0] instanceof Request ? args[0].url : String(args[0]);
    return new URL(url).hostname === "registry.npmjs.org"
      ? Promise.reject(new Error("Tests can't reach npm."))
      : real(...args);
  },
  { preconnect: real.preconnect },
);

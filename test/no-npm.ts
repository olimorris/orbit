/** Fails every request to npm, so no test looks up a real adapter version or installs one. Everything else goes through. */
const real = globalThis.fetch;
globalThis.fetch = Object.assign(
  (...args: Parameters<typeof fetch>) => {
    const url = args[0] instanceof Request ? args[0].url : String(args[0]);
    return new URL(url).hostname === "registry.npmjs.org" ? Promise.reject(new Error("Tests can't reach npm.")) : real(...args);
  },
  { preconnect: real.preconnect },
);

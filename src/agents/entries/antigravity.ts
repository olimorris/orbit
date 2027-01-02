import type { AgentEntry } from "../contract.ts";

export const antigravity = {
  label: "Antigravity",
  command: ["agy", "acp"],
  home: ["~/.gemini/antigravity-cli"],
  sites: ["daily-cloudcode-pa.googleapis.com", "www.googleapis.com"],
  needs: { localPorts: true, systemCertificates: true },
  login: {
    help: "Run `agy` and log in, then check that `agy models` lists the models. Orbit never signs in for you.",
  },
  limitMessages: ["individual quota reached"],
} satisfies AgentEntry;

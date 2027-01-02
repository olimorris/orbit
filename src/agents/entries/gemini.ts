import type { AgentEntry } from "../contract.ts";

export const gemini = {
  label: "Gemini",
  command: ["gemini", "--acp"],
  home: ["~/.gemini"],
  // The usual hosts for an API key and a Google login. They haven't been checked live.
  sites: ["generativelanguage.googleapis.com", "cloudcode-pa.googleapis.com", "oauth2.googleapis.com"],
  login: {
    help: "Run `gemini` and log in, or set GEMINI_API_KEY. Orbit never signs in for you.",
    env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
} satisfies AgentEntry;

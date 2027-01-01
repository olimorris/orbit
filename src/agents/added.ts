import { homedir } from "node:os";
import type { Guard } from "./guard.ts";
import { inFull } from "../paths.ts";

/** One entry of `addedAgents` in the personal config: an ACP agent Orbit has no guard for (ADR 0072). */
export type AddedAgent = {
  name: string;
  /** The program and its arguments. */
  command: string[];
  allowedSites?: string[];
  writableFolders?: string[];
  allowLocalPorts?: boolean;
  allowSystemCertificateCheck?: boolean;
};

/** Nothing about the agent is known, so the sandbox is all that holds it, and that only holds a reviewer. */
export const addedGuard = (a: AddedAgent, home = homedir()): Guard => ({
  covers: "reviewer",
  keptBy: "the sandbox",
  limits: "Only the sandbox holds it, and that lets it change nothing in the repo.",
  onlySandbox: true,
  sandbox: {
    sites: a.allowedSites ?? [],
    folders: (a.writableFolders ?? []).map((f) => inFull(f, home)),
    weakerNetwork: a.allowSystemCertificateCheck === true,
    localBinding: a.allowLocalPorts === true,
    widenIn: "its `addedAgents` entry in ~/.config/orbit/config.json",
  },
});

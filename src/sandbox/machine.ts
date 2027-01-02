/** What the sandbox runs on. Tests change it, so none depends on the machine it runs on. */
export const machine: {
  platform: string;
  /** Where programs are looked for. Default: the session's own PATH. */
  path?: string;
  /** Orbit's own folder, which the sandbox's program is found from. Default: the running one. */
  root?: string;
  /** What reads the system's log of refusals. Default: the system's own program. */
  log?: string;
} = { platform: process.platform };

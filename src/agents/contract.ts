import { z } from "zod";
import { isFullFolder, isSite } from "../config/sandbox-settings.ts";

/**
 * Everything Orbit needs to know about an ACP agent, as plain data. A shipped agent and one a user writes in their config have
 * the same shape. Nothing reads it yet: the guards and `registry.ts` still run every agent (ADR 0095).
 */

const text = z.string().min(1);

const folder = z
  .string()
  .refine(
    (path) => isFullFolder(path) && !/[*?[\]]/.test(path),
    "must be a path that starts with / or ~/, with no wildcard",
  );

/** A folder that the variable `env` can move. `else` is where it is when that isn't set. */
const movableFolder = z.strictObject({ env: text, else: folder });

const homeFolder = z.union([folder, movableFolder], {
  // A union only says "Invalid input". This says what's wrong with the form that was written, such as an unknown key's name.
  error: ({ input, errors }) => {
    const [asPath, asMovable] = errors as z.core.$ZodIssue[][];
    const problems = typeof input === "object" && input !== null ? asMovable : asPath;
    return problems?.map(({ path, message }) => [...path, message].join(": ")).join(". ");
  },
});

const site = z.string().refine(isSite, 'must be a host name like "api.example.com"');

const compiles = (pattern: string) => {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
};

/** An entry as it's written. It fills in no defaults, so a parsed entry is the same as the one written. `agentFrom` adds them. */
export const agentEntry = z.strictObject({
  /** Starts the ACP server: the program, then its arguments. */
  command: z.array(z.string()).min(1),
  label: text.optional(),
  /** An npm adapter that Orbit keeps up to date. */
  package: text.optional(),
  env: z.record(text, z.string()).optional(),
  /** The agent's own folders, which it may write: its login, settings and saved chats. */
  home: z.array(homeFolder).optional(),
  /** The hosts it reaches for its model and login. */
  sites: z.array(site).optional(),
  /** What the sandbox must open for it to work. */
  needs: z
    .strictObject({
      localPorts: z.literal(true).optional(),
      systemCertificates: z.literal(true).optional(),
      terminal: z.literal(true).optional(),
    })
    .optional(),
  login: z
    .strictObject({
      /** Tells the user how to log in. */
      help: text,
      /** Variables that hold a login. */
      env: z.array(text).optional(),
      /** The ACP login method to use when one of `env` is set. */
      method: text.optional(),
    })
    .optional(),
  session: z
    .strictObject({
      /** The ACP session options to set, by ID. */
      options: z.record(text, z.string()).optional(),
      /** Sent unchanged as `_meta`. */
      meta: z.record(z.string(), z.json()).optional(),
    })
    .optional(),
  /** How long the agent waits for an MCP tool's answer. */
  toolCallSeconds: z.number().positive().optional(),
  /** How the agent says its plan or quota is used up. Each is a regular expression, matched without regard to case. */
  limitMessages: z.array(text.refine(compiles, "must be a valid regular expression")).optional(),
});

export type AgentEntry = z.input<typeof agentEntry>;

/** An entry with its name, and its defaults filled in. */
export type Agent = AgentEntry & { name: string; label: string; toolCallSeconds: number };

/** Short enough for an agent that stops a call at 60 seconds, as Codex does. */
const DEFAULT_TOOL_CALL_SECONDS = 50;

export const agentFrom = (name: string, entry: AgentEntry): Agent => ({
  ...entry,
  name,
  label: entry.label ?? name,
  toolCallSeconds: entry.toolCallSeconds ?? DEFAULT_TOOL_CALL_SECONDS,
});

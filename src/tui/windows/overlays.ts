/**
 * Every overlay, picker and popup the TUI draws over or into the screen. No window may run past the terminal's last
 * row (design-system.md, Overflow). `test/overlays.test.tsx` opens each one at 80x24 and 130x50, and fails when an
 * entry here has no opener in the test. Add a new overlay here, give its box the id `overlay-<id>`, and add its opener.
 */
export const OVERLAYS = [
  { id: "keys-chat", what: "the ? key list on the Chat screen" },
  { id: "keys-chat-rail", what: "the ? key list on the Chat screen with the rail shown" },
  { id: "keys-tasks", what: "the ? key list on the Tasks screen" },
  { id: "keys-orbit", what: "the ? key list on the Orbit screen" },
  { id: "model", what: "the /model and /agents picker" },
  { id: "resume", what: "the /resume picker of past conversations" },
  { id: "slash", what: "the / command list over the input" },
  { id: "slash-task", what: "the / command list over the reply input in a task thread" },
  { id: "code", what: "the newest folded code block of the Chat, opened with ctrl+o" },
  { id: "lifecycle", what: "the lifecycle picker in a task thread" },
] as const;

export type OverlayId = (typeof OVERLAYS)[number]["id"];

/** The ID a window's outer box carries, so a test can find it. */
export const overlayId = (id: OverlayId) => "overlay-" + id;

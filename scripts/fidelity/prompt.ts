/** The one task every profile gets, so runs differ only by config. */
export const TASK_PROMPT =
  "Add a function `truncate(s: string, n: number)` to src/text.ts. It returns s unchanged when s.length <= n, otherwise the first n-1 characters followed by \"…\". Add tests for it in test/text.test.ts and keep the existing one passing.";

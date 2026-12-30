import { afterAll, beforeAll, spyOn } from "bun:test";
import { $ } from "bun";
import * as git from "../../src/tasks/git.ts";

/** Gives the repo an origin that passes for GitHub. git rewrites its URL to the local bare repo, so nothing leaves the machine. */
export async function githubOrigin(dir: string, bare: string) {
  const url = "https://github.com/o/r.git";
  await $`git remote add origin ${url} && git config url.${bare}.insteadOf ${url}`.cwd(dir).quiet();
}

/**
 * For a file whose repos have no remote, so their tasks end on the branch: skips the origin check while its tests run.
 * `real` puts the check back for one test.
 */
export function skipOriginCheck() {
  let spy: { mockRestore(): void };
  const skip = () => {
    spy = spyOn(git, "originProblem").mockResolvedValue(undefined);
  };
  beforeAll(skip);
  afterAll(() => spy.mockRestore());
  return {
    async real(f: () => Promise<void>) {
      spy.mockRestore();
      try {
        await f();
      } finally {
        skip();
      }
    },
  };
}

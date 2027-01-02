# Changelog

## [0.1.6](https://github.com/olimorris/orbit/compare/v0.1.5...v0.1.6) (2027-01-02)


### Features

* give named skills to agents that can't limit theirs ([#639](https://github.com/olimorris/orbit/issues/639)) ([b00b3fc](https://github.com/olimorris/orbit/commit/b00b3fccbc6f823174fe2c41cc1c65337b8421a2))
* label queued messages in the chat ([#650](https://github.com/olimorris/orbit/issues/650)) ([5798b1a](https://github.com/olimorris/orbit/commit/5798b1ad3239b8bb32207f21a5604507c5825a4a))
* run a saved prompt after a number of merged PRs ([#632](https://github.com/olimorris/orbit/issues/632)) ([40a9c58](https://github.com/olimorris/orbit/commit/40a9c58ad416ee4d9f8ac4e52894fbd48f9108c1))
* run a saved prompt at a set time ([#631](https://github.com/olimorris/orbit/issues/631)) ([d5344d3](https://github.com/olimorris/orbit/commit/d5344d3d6d2333f7a3b0c264bfbf7065861c689f))
* save prompts and run them with /run ([#629](https://github.com/olimorris/orbit/issues/629)) ([48dcdcf](https://github.com/olimorris/orbit/commit/48dcdcf03a06a2f6ea8758f6e9e2406e1b3545e7))
* ship the new orchestrator prompt and design skill ([#651](https://github.com/olimorris/orbit/issues/651)) ([56346d7](https://github.com/olimorris/orbit/commit/56346d70d07f52076f3afc1753f4b42e20b43d3e))
* show a helper's running time in whole minutes ([#649](https://github.com/olimorris/orbit/issues/649)) ([cdb6bd5](https://github.com/olimorris/orbit/commit/cdb6bd5f68b1126805fa455b5b85a2477c91e18f))


### Bug Fixes

* count only a moved file's changed lines in the merge gate ([#637](https://github.com/olimorris/orbit/issues/637)) ([7cee384](https://github.com/olimorris/orbit/commit/7cee3840543cb09f86fa064f2294970b5394bf4e))
* say nothing about an MCP server Orbit stops as it quits ([#645](https://github.com/olimorris/orbit/issues/645)) ([523c27f](https://github.com/olimorris/orbit/commit/523c27fd7863fb58f9af8b7fff527e3df8767e79))
* wait for a PR's checks after a reload before merging it for the user ([#644](https://github.com/olimorris/orbit/issues/644)) ([4f1c77c](https://github.com/olimorris/orbit/commit/4f1c77c123fc1e1e02ebf3e922468c3e81b03dbf))

## [0.1.5](https://github.com/olimorris/orbit/compare/v0.1.4...v0.1.5) (2027-01-01)


### Features

* keep count of checks that fail and then pass on a rerun ([#624](https://github.com/olimorris/orbit/issues/624)) ([156fa5a](https://github.com/olimorris/orbit/commit/156fa5a0dc92b69abb02cbc68f490859649d198b))
* let the orchestrator change one line of the roadmap ([#621](https://github.com/olimorris/orbit/issues/621)) ([db1d4b3](https://github.com/olimorris/orbit/commit/db1d4b3413537b8acd2bd23bf327e58740e216a7))
* renew gh's login outside the sandbox before it runs out ([#620](https://github.com/olimorris/orbit/issues/620)) ([20a95cb](https://github.com/olimorris/orbit/commit/20a95cb2b02d5716ebc0834ac05dd44d7c49fc4b))
* report it when a merge breaks the checks on main ([#623](https://github.com/olimorris/orbit/issues/623)) ([ae75a3e](https://github.com/olimorris/orbit/commit/ae75a3edac88b914995ed4f255fd12e41b5be181))
* tell the orchestrator about issues a worker found outside its task ([#625](https://github.com/olimorris/orbit/issues/625)) ([3184433](https://github.com/olimorris/orbit/commit/318443360cc7c94a527400ec8389d34fdcb2c8d9))
* warn before a task's last review, and offer one more when they run out ([#626](https://github.com/olimorris/orbit/issues/626)) ([d60b570](https://github.com/olimorris/orbit/commit/d60b570b60406a33f40397fe356f254af59bf059))


### Bug Fixes

* allow more read-only git and gh commands for the orchestrator ([#622](https://github.com/olimorris/orbit/issues/622)) ([4ce452b](https://github.com/olimorris/orbit/commit/4ce452bb0b4ff68d4a25b644646172c2f40b06e8))
* keep the slash on a new folder a task owns, so Linux doesn't make it a file ([#617](https://github.com/olimorris/orbit/issues/617)) ([58a84d6](https://github.com/olimorris/orbit/commit/58a84d616e56013ad8df302e766a3a95b3ae9c5e))
* name the owned path when it's why the sandbox stopped a worker ([#619](https://github.com/olimorris/orbit/issues/619)) ([26ff86a](https://github.com/olimorris/orbit/commit/26ff86af2520c15ffb8b74859e57246bdd029b1d))
* rebase a task that's sent back from merge ([#627](https://github.com/olimorris/orbit/issues/627)) ([4e33f78](https://github.com/olimorris/orbit/commit/4e33f7878fb41feec8c17adfc65690002b872003))
* say how to renew gh's login when it runs out in the sandbox ([#616](https://github.com/olimorris/orbit/issues/616)) ([97a57b3](https://github.com/olimorris/orbit/commit/97a57b33156155ef32f551b97a01aaa799136ba0))

## [0.1.4](https://github.com/olimorris/orbit/compare/v0.1.3...v0.1.4) (2026-12-31)


### Bug Fixes

* block a task whose dependency no longer exists, without stopping the queue ([#615](https://github.com/olimorris/orbit/issues/615)) ([9257007](https://github.com/olimorris/orbit/commit/925700758f7a9db5f6aab8f3d35036e0f3467361))
* fix the resumed Antigravity session that sometimes can't prove its hook ([#604](https://github.com/olimorris/orbit/issues/604)) ([75ede79](https://github.com/olimorris/orbit/commit/75ede7953807323b10eff13e9102eae64492c1d1))
* give the open window one owner for keys, pastes and ctrl+c ([#607](https://github.com/olimorris/orbit/issues/607)) ([16154de](https://github.com/olimorris/orbit/commit/16154de128dd5bc0f6d8c8ba28e682b12688de20))
* never lose log lines that are still being written ([#606](https://github.com/olimorris/orbit/issues/606)) ([458c4d1](https://github.com/olimorris/orbit/commit/458c4d124c6794d7116c949ed07b6c460b63752a))
* read workflow.yaml once, so a config change can't stop Orbit starting ([#610](https://github.com/olimorris/orbit/issues/610)) ([a7b08bf](https://github.com/olimorris/orbit/commit/a7b08bfb40e6955caaeca25b0a0c85aa95ace45b))

## [0.1.3](https://github.com/olimorris/orbit/compare/v0.1.2...v0.1.3) (2026-12-31)


### Features

* keep a Linux machine awake while tasks run ([#598](https://github.com/olimorris/orbit/issues/598)) ([09a011a](https://github.com/olimorris/orbit/commit/09a011a08df00c525042b3ee44055e85b257b5f8))
* run agents inside the sandbox on Linux ([#601](https://github.com/olimorris/orbit/issues/601)) ([1c8e6c7](https://github.com/olimorris/orbit/commit/1c8e6c7677f5ffeeca337a3ae89edf8c3fbb631f))


### Bug Fixes

* always delete the sandbox's temp folders when Orbit quits ([#602](https://github.com/olimorris/orbit/issues/602)) ([a278164](https://github.com/olimorris/orbit/commit/a27816472703d5c8900efa145a223378cc70fcdb))
* only show doctor warnings that matter to this setup ([#599](https://github.com/olimorris/orbit/issues/599)) ([37fccd7](https://github.com/olimorris/orbit/commit/37fccd7bc6a647d4c1cecf1a84edfffa6ec2b150))

## [0.1.2](https://github.com/olimorris/orbit/compare/v0.1.1...v0.1.2) (2026-12-31)


### Features

* ask to turn off the sandbox when it stops a worker ([#572](https://github.com/olimorris/orbit/issues/572)) ([87155ee](https://github.com/olimorris/orbit/commit/87155eea4154a0149649cf38bb264bbf933f0810))
* block writes to GitHub from inside the sandbox ([#570](https://github.com/olimorris/orbit/issues/570)) ([f796484](https://github.com/olimorris/orbit/commit/f796484028ee459a74435feae2113179d652e673))
* draw the screen before restoring tasks, and say when it's starting ([#594](https://github.com/olimorris/orbit/issues/594)) ([c2172c6](https://github.com/olimorris/orbit/commit/c2172c6d4bf74930ade96e1313d93582107413f3))
* give a new install the newest agent adapters ([#546](https://github.com/olimorris/orbit/issues/546)) ([551067c](https://github.com/olimorris/orbit/commit/551067c3b1984e77413cc02385e0b7a6467632b1))
* keep the screen up during a reload ([#577](https://github.com/olimorris/orbit/issues/577)) ([e92b4cb](https://github.com/olimorris/orbit/commit/e92b4cba2a4bafe93de93373a9174412c3a2b1b7))
* let any ACP agent review inside the sandbox ([#558](https://github.com/olimorris/orbit/issues/558)) ([8dc6049](https://github.com/olimorris/orbit/commit/8dc6049352950e67b9b727327990ae144f4e1f34))
* let sharedDocs take patterns like docs/guide/* ([#597](https://github.com/olimorris/orbit/issues/597)) ([4533efc](https://github.com/olimorris/orbit/commit/4533efca6c9ee0fc42a4571a17908738ca135af6))
* let the orchestrator offer the fix when the sandbox blocks its tools ([#583](https://github.com/olimorris/orbit/issues/583)) ([686475a](https://github.com/olimorris/orbit/commit/686475a1ee8dce186ad95daecdb414704fbb730c))
* let the user name a task's model in the chat ([#575](https://github.com/olimorris/orbit/issues/575)) ([63548ed](https://github.com/olimorris/orbit/commit/63548ed3058e0fa8bbbd29cdeb2b7ed9586ae77f))
* reload by itself after a confirmed config change ([#579](https://github.com/olimorris/orbit/issues/579)) ([161b0ae](https://github.com/olimorris/orbit/commit/161b0ae7abcb20273b4b117a587eabf389989d1d))
* run reviewers inside the sandbox where it's installed ([#554](https://github.com/olimorris/orbit/issues/554)) ([165449c](https://github.com/olimorris/orbit/commit/165449c2d601ce52e3e15ee5ccf2bfabc3402fcc))
* run spec, research, design and helper agents inside the sandbox ([#561](https://github.com/olimorris/orbit/issues/561)) ([bfbc054](https://github.com/olimorris/orbit/commit/bfbc054569e63839fa69f68dab1fcffdd0b9579e))
* run the orchestrator inside the sandbox ([#581](https://github.com/olimorris/orbit/issues/581)) ([b2eb42d](https://github.com/olimorris/orbit/commit/b2eb42df937d1c86f1c068e8408fec1a001040cc))
* run the user's own tool servers outside the orchestrator's sandbox ([#586](https://github.com/olimorris/orbit/issues/586)) ([77907ea](https://github.com/olimorris/orbit/commit/77907ea7548f74b3218ca98d590b830e1c2f24dc))
* run workers and Orbit's checks inside the sandbox ([#564](https://github.com/olimorris/orbit/issues/564)) ([5f0d04e](https://github.com/olimorris/orbit/commit/5f0d04ea8b45d74b2d613adea86a30981455ae0c))
* set up the Linux sandbox with one command ([#557](https://github.com/olimorris/orbit/issues/557)) ([7b45858](https://github.com/olimorris/orbit/commit/7b4585863aa8924565efd0ed8c2c85b5a35beefc))
* ship the sandbox with Orbit, on by default ([#556](https://github.com/olimorris/orbit/issues/556)) ([172e414](https://github.com/olimorris/orbit/commit/172e4144592cfa34b525ce4cdf7f1cd5223408d9))
* show or hide done tasks with ctrl+g from anywhere ([#582](https://github.com/olimorris/orbit/issues/582)) ([dd04102](https://github.com/olimorris/orbit/commit/dd04102958ff6ed44ed4be5ecb778d25ef59356a))
* show running helpers in the tasks list ([#591](https://github.com/olimorris/orbit/issues/591)) ([e0cc105](https://github.com/olimorris/orbit/commit/e0cc1058ae6bc9953aee460e7b63612044089821))
* show the newest done tasks first ([#593](https://github.com/olimorris/orbit/issues/593)) ([c0f02ed](https://github.com/olimorris/orbit/commit/c0f02eddbcce1e6f93f84da0bd2c17b58df334d6))
* tell the user when work is held for memory or CPU ([#574](https://github.com/olimorris/orbit/issues/574)) ([45b46c0](https://github.com/olimorris/orbit/commit/45b46c02161881fc6168cc1f292a4cb0dc23f849))
* **tui:** keep an open plan question at the bottom of the chat ([#530](https://github.com/olimorris/orbit/issues/530)) ([86bdb48](https://github.com/olimorris/orbit/commit/86bdb4875db4214fea33e0f8b1d6fd20f9bf00da))


### Bug Fixes

* describe simple settings in one place ([#551](https://github.com/olimorris/orbit/issues/551)) ([3002c85](https://github.com/olimorris/orbit/commit/3002c859e04d4d1c53d3e0933bcbabcf29d3573d))
* don't count checks refused during a reload as a loop ([#580](https://github.com/olimorris/orbit/issues/580)) ([a14c3eb](https://github.com/olimorris/orbit/commit/a14c3eb430c4bb9c29ec1a71da8382708210325d))
* don't stop a worker for rerunning checks after it changed files ([#573](https://github.com/olimorris/orbit/issues/573)) ([ae4cb4a](https://github.com/olimorris/orbit/commit/ae4cb4a81038c27d811fa59c3f7f14c95dad8154))
* fix a question that briefly stops being answerable ([#538](https://github.com/olimorris/orbit/issues/538)) ([448b1c5](https://github.com/olimorris/orbit/commit/448b1c5b3bad34e566457bd825b56e5ef9a19461))
* fix Antigravity's guard check failing after a full restart ([#541](https://github.com/olimorris/orbit/issues/541)) ([25a1ee9](https://github.com/olimorris/orbit/commit/25a1ee985256877f9c734533e9b48f913a75dd55))
* fix comments and splits in specs with unusual text ([#563](https://github.com/olimorris/orbit/issues/563)) ([a3532da](https://github.com/olimorris/orbit/commit/a3532da5a1e519df7d7190ca60b129089a1c18a4))
* fix deleted pastes and messages queued before a quit ([#562](https://github.com/olimorris/orbit/issues/562)) ([24bb1e4](https://github.com/olimorris/orbit/commit/24bb1e499c58b7b36f21d3fd019b26344586ad01))
* fix the broken main: bun run test ([#571](https://github.com/olimorris/orbit/issues/571)) ([2401e94](https://github.com/olimorris/orbit/commit/2401e945701e09c042d6d8fa63efc6f64c991ea5))
* fix the broken main: bun run test ([#576](https://github.com/olimorris/orbit/issues/576)) ([3a26af6](https://github.com/olimorris/orbit/commit/3a26af6ee86bd7dca590476f1cd5fbb2b04e40bd))
* fix the broken main: bun run typecheck ([#569](https://github.com/olimorris/orbit/issues/569)) ([58c3935](https://github.com/olimorris/orbit/commit/58c393542a5bc43d0f5f7a515f3cce98ee3ef678))
* fix two bugs when changing the orchestrator's model ([#566](https://github.com/olimorris/orbit/issues/566)) ([5cad780](https://github.com/olimorris/orbit/commit/5cad78036d8db70522cf3bd20ca53f45ced36c18))
* keep a message sent while a restart is waiting ([#544](https://github.com/olimorris/orbit/issues/544)) ([c0712d1](https://github.com/olimorris/orbit/commit/c0712d18652b77aa301762099ccf0213fce9ee7a))
* keep a sent-back task's note when Orbit restarts ([#548](https://github.com/olimorris/orbit/issues/548)) ([73f4613](https://github.com/olimorris/orbit/commit/73f4613eb9df72d9845884b90e718661cb2399a0))
* keep an approval given during a rebase, and don't build a dropped task ([#534](https://github.com/olimorris/orbit/issues/534)) ([59d9af2](https://github.com/olimorris/orbit/commit/59d9af241cce1ea38a795a7bbecaaf6d055fcc44))
* let reviewers open a task's screenshots inside the sandbox ([#592](https://github.com/olimorris/orbit/issues/592)) ([923af31](https://github.com/olimorris/orbit/commit/923af3111d9701c2ca1752755f72cabfb16deab1))
* lock the orchestrator's tools to the orchestrator ([#547](https://github.com/olimorris/orbit/issues/547)) ([5c6309c](https://github.com/olimorris/orbit/commit/5c6309c6df2f5741dfb6d345c1069a0c043f0b06))
* make orbit sandbox setup's output short and readable ([#596](https://github.com/olimorris/orbit/issues/596)) ([e548732](https://github.com/olimorris/orbit/commit/e5487323c9aff2f20ab1b6a8c854bfdc02310c05))
* read the autonomy level from the home folder Orbit was given ([#522](https://github.com/olimorris/orbit/issues/522)) ([a7544c1](https://github.com/olimorris/orbit/commit/a7544c126f26da749e16200b779d1e509b6776e6))
* report three config mistakes Orbit misses ([#568](https://github.com/olimorris/orbit/issues/568)) ([759139d](https://github.com/olimorris/orbit/commit/759139de2725325e392948a77f56a2f4af5063e5))
* save two reviewers' handovers in order ([#540](https://github.com/olimorris/orbit/issues/540)) ([bdf7d23](https://github.com/olimorris/orbit/commit/bdf7d2370a862cf598b63eb922ca7d8eb35f25e2))
* stop a burst of refused git writes from flooding the orchestrator ([#585](https://github.com/olimorris/orbit/issues/585)) ([6b69d4b](https://github.com/olimorris/orbit/commit/6b69d4b9a36cba2132607ea616de3bee326a5a4c))
* stop a sent-back task's message saying "queued: undefined" ([#529](https://github.com/olimorris/orbit/issues/529)) ([cc6cb25](https://github.com/olimorris/orbit/commit/cc6cb25bfb70adf4fa8b242a280f91878b8f0bf0))
* **tui:** keep a long paste's text when a past prompt is recalled ([#543](https://github.com/olimorris/orbit/issues/543)) ([e4568f4](https://github.com/olimorris/orbit/commit/e4568f41be436eb87c6dc9fe7e26ef336e357f26))
* **tui:** keep the terminal's colours after a restart ([#542](https://github.com/olimorris/orbit/issues/542)) ([493d209](https://github.com/olimorris/orbit/commit/493d209b7fe0eb4c04a6b844f1e0d4802c662094))


### Performance Improvements

* check the sandbox once when the orchestrator starts ([#590](https://github.com/olimorris/orbit/issues/590)) ([27da596](https://github.com/olimorris/orbit/commit/27da5965f2dc1b4c146ccbc22390990c8e8f1e94))

## [0.1.1](https://github.com/olimorris/orbit/compare/v0.1.0...v0.1.1) (2026-12-28)


### Features

* go past the worker limit while the machine is quiet ([#512](https://github.com/olimorris/orbit/issues/512)) ([a4b1d11](https://github.com/olimorris/orbit/commit/a4b1d11cb24fef493ba1a9c5aa86465cd3ea9b9c))
* hold new work while the machine is short of CPU or memory ([#510](https://github.com/olimorris/orbit/issues/510)) ([c0bb3e9](https://github.com/olimorris/orbit/commit/c0bb3e974ecd8437745f31c45a5b33e3248e100e))
* keep agent adapters on the newest version ([#520](https://github.com/olimorris/orbit/issues/520)) ([331d1e8](https://github.com/olimorris/orbit/commit/331d1e8fbda3b8007343ca923b9fbf6451342289))
* rename 20 config settings to say what they do ([#518](https://github.com/olimorris/orbit/issues/518)) ([15eb5f2](https://github.com/olimorris/orbit/commit/15eb5f23365298e8260f27d4df2efe42b0472905))
* rename writeFolders to orchestrator.editableFolders ([#513](https://github.com/olimorris/orbit/issues/513)) ([fb1cf2e](https://github.com/olimorris/orbit/commit/fb1cf2e1ebc1f88e5044d03bac07904f17666fbe))


### Bug Fixes

* fix the dismissed-warning test that fails at random ([#517](https://github.com/olimorris/orbit/issues/517)) ([a07a4cc](https://github.com/olimorris/orbit/commit/a07a4cc416f9cfd5206c896fb5e09b4ff05451e1))
* fix the tests that fail at random on a busy machine ([#516](https://github.com/olimorris/orbit/issues/516)) ([ab85b81](https://github.com/olimorris/orbit/commit/ab85b81d4112e0c6367d0f2f7d5bf40e6f05a1b7))
* report a bad workers.max instead of dropping the limit ([#515](https://github.com/olimorris/orbit/issues/515)) ([9136ad3](https://github.com/olimorris/orbit/commit/9136ad368bf35d0b8140afed0766a1f3e4dad2e3))
* report a mistyped key under instructions.rules ([#514](https://github.com/olimorris/orbit/issues/514)) ([b9f571f](https://github.com/olimorris/orbit/commit/b9f571f7f91d2039177057514c33f3c3be6ee72d))
* stop doctor counting an agent named only in a comment ([#519](https://github.com/olimorris/orbit/issues/519)) ([2ef3159](https://github.com/olimorris/orbit/commit/2ef3159dae0de3b620b6a773079c476921713b5b))

## 0.1.0 (2026-12-28)

The first release of Orbit, a terminal app that takes your coding agents' work from spec to merge and checks each step with code.

- Plan with one agent, and Orbit runs the tasks side by side
- A task moves on only when its checks pass
- Mix agents over the Agent Client Protocol: Claude and Codex in any role, Antigravity as a reviewer
- Each worker can edit only the paths it owns
- By default, no PR merges until you approve it
- Each repo sets its own stages, reviewers and merge rules

Runs on macOS and Linux. You need Bun, git, the GitHub CLI, and Claude Code or Codex.

    bun install -g @olimorris/orbit

Then follow [First run](https://github.com/olimorris/orbit/blob/main/docs/guide/getting-started.md).

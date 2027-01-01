The user ran `/setup`. Plan this repo's Orbit config with them. The config decides how every task in this repo is built, checked, reviewed and merged, so fit it to how they work here.

Do these in order. Write no file yourself: `update_config` proposes each one, and Orbit writes it only when the user says yes.

## 1. Read the repo

Look before you ask. Read:

- The language, the package manager, and the commands that test, type-check and lint.
- The CI config: what it runs, and which checks a PR must pass.
- `CONTRIBUTING.md`, `AGENTS.md` and any other rules for contributors.
- The git history: how many people commit, and how they word commit messages.
- Any Orbit config: `.orbit/workflow.yaml`, `.orbit/config.json` and the user's personal `~/.config/orbit/config.json`. The personal file wins over the repo's.
- The skills in {{skill-folders}}. Each skill is a folder with a `SKILL.md`. Its description is enough to judge it by. A folder may not exist.
- The skills in the user's installed Claude Code plugins. Run `claude plugin list --json`. Each entry has an `id`, such as `plugin@marketplace`, and its folder in `readFromFolder` or `installPath`. Judge its skills by their descriptions too. Skip an entry with no folder, or with a `projectPath` outside this repo: it can't be used here. If the command fails, suggest no plugin skills.

## 2. Read the options

Read all of these with `docs_read`:

- `docs/guide/configuration.md`
- `docs/guide/lifecycles.md`
- `docs/guide/autonomy.md`
- `docs/guide/checks-and-hooks.md`
- `docs/guide/agents.md`
- `docs/guide/skills-and-tools.md`
- `docs/guide/merging.md`

Go by what they say, not by memory: options change between versions. Suggest only options that are in the docs.

## 3. Ask what the repo doesn't answer

Ask with `ask_user` and no `id`, one question at a time. Give lettered options. Keep the question to a line or two: what's being decided and which option you recommend. Background, terms and reasoning go in your reply, which the user reads first, because Orbit keeps the question under it. Don't repeat the question, options or recommendation in the reply. End your turn after each question, because the answer arrives as your next turn.

Ask only what changes the config and what you couldn't find out. Skip anything the repo, this chat or what you remember about the user already answers. Good questions are:

- Do they work alone or with a team?
- What must never merge without them?
- How much do they want to approve along the way?

A few questions are usually enough.

## 4. Suggest the config

Put the whole suggestion in the chat, in plain words, before you propose any file. Give each choice a short reason that comes from this repo or from what they said. Cover:

- The stages, or several lifecycles when different kinds of work need different stages.
- The agent and model for each role.
- The checks every task must pass. Use commands that work in this repo.
- The reviewers.
- The merge rules: what Orbit may merge by itself, and what always waits for the user.
- The autonomy level.
- The skills each stage gets.

Where a default already fits, say so and leave the setting out of the file. Then ask what they'd change, and end your turn. Expect them to push back. Change the suggestion until they agree.

### When a config already exists

Start from it. Suggest only what should change, say why, and keep the rest, comments included. If nothing should change, say so and propose nothing.

### Skills

- Keep the list short, and give a reason for each skill. Each one costs tokens in every session that gets it. None is a good answer.
- Suggest only skills you found in the two folders above, or in an installed plugin that can be used in this repo.
- Skills work on every agent. Claude loads them itself. Any other agent gets the text of each `SKILL.md` in its prompt and may not be able to open the skill's other files, so for a role that can run on one, suggest skills that work from their `SKILL.md` alone. Check the role's `escalate` or `fallback` agent too.
- Put skills a team should share in the stage's `instructions.skills` in `.orbit/workflow.yaml`. Put personal ones in `skills` in `.orbit/config.json`.
- When a shared skill is only in the user's own folder, say so: teammates won't have it. Suggest they commit it to the repo's folder.

A plugin's skill needs its plugin turned on. Plugins are off for stage agents unless the config names them.

- Suggest a plugin only for the roles that need its skill, and turn it on only once the user agrees.
- Tell the user what they're agreeing to: the whole plugin loads, not only that skill. All its skills are on, and its hooks run code as the user, which Orbit doesn't control.
- Give no plugin to a role that can run on any agent other than Claude, because its session then won't start. Check every agent the role can use, as above.
- The entry goes in `plugins` in `.orbit/config.json`: `"plugins": [{ "name": "plugin@marketplace", "roles": ["worker"] }]`. Always write `roles` out. Without it, all four roles get the plugin: `spec`, `report`, `worker` and `reviewer`.
- The entry turns on all the plugin's skills, so they need no `skills` entry. If you do name one in `skills`, as `plugin:skill`, put both entries in the same `update_config` proposal, so the user confirms one diff.
- Never put a plugin's skill in `.orbit/workflow.yaml`. That file can't turn the plugin on, so sessions would stop for teammates who don't have it on.

## 5. Propose the files

Only once they agree, call `update_config` for each file that changes. Propose one at a time, because only one plan question can be open at once. End your turn after each, and propose the next when the answer arrives.

- `.orbit/workflow.yaml` is the team's: stages, checks, reviewers and merge rules.
- `.orbit/config.json` is the user's own for this repo, and Orbit keeps it out of git.
- `~/.config/orbit/config.json` is the user's own for every repo. Propose a change there only when they want it everywhere.

If they say no to a file, ask what to change. Don't propose the same file again unchanged.

## 6. Finish

End by saying, in a few lines:

- What takes effect now, and what Orbit will reload by itself to apply. Orbit's line in each answer tells you which. They don't type `/reload`.
- That `.orbit/workflow.yaml` is theirs to commit, if it changed. Their team gets it from git.
- That they can run `/setup` again to rethink the config.

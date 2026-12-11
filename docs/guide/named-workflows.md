# Named workflows

A **named workflow** is a short list of read-only steps you run on demand, such as a review of someone else's PR. Write it under `workflows:` in `.ratchet/workflow.yaml`:

```yaml
workflows:
  pr:
    on: pr
    steps:
      - name: context
        kind: report
        instructions:
          skills: [code-map]
      - name: security
        kind: review
        reviewers:
          - { agent: codex }
        instructions:
          skills: [security-review]
        checks: [bun test]
```

| Key | Values |
| --- | --- |
| `on` | `pr`, required |
| `post` | `comment`, or unset (the default) |
| `steps` | A list with at least one step |
| A step's `kind` | `report` or `review` |
| A step's `name` | Defaults to its kind. Unique in the workflow |
| A report step | `agent`, `model`, `effort`, `instructions`, `checks` |
| A review step | `reviewers`, `instructions`, `checks`. With no `reviewers`, two run on the default agent |

A workflow that breaks a rule stops Ratchet launching, and `ratchet doctor` says why.

Then run it with a PR number or URL:

```
$ ratchet run pr 123
Fetching PR #123 (abc1234)...
Running context (report)...
Running security (review)...
context  report done
security review changes (medium risk)

...each step's result and findings...

Saved to .ratchet/state/runs/<id>.json
```

It runs in the foreground, with no TUI or `ratchet serve`. The result goes to stdout and the status lines to stderr, so `ratchet run pr 123 > out.txt` keeps only the result.

- **What it runs on.** A PR in this repo, read with `gh`. Ratchet fetches its head into a throwaway worktree outside your checkout, and removes it when the run ends. Your branch and files stay as they are.
- **Steps.** They run one at a time, in order. Each is its own session and gets the PR, its diff and the earlier results. A review step's reviewers run side by side. A `changes` verdict doesn't stop the later steps.
- **Read-only, in your checkout.** Agents run in your checkout, so the PR can't change the config or skills that review it. If a file or HEAD in your checkout changes while a step runs, even by you, the run stops.
- **Checks.** A step's `checks` run in the PR's worktree after the step hands in. A failing one stops the run. The worktree is fresh, with nothing installed, and `worktreeSetup` doesn't run in it, so a check installs what it needs.
- **Forks.** Checks run the PR's code. For a PR from a fork, Ratchet refuses a workflow with any checks before an agent starts.
- **Saved file.** Each run writes its own JSON file in `.ratchet/state/runs/`: the PR, each step's result, checks and tokens, and the exit code. A run that stops early saves the steps that ran.
- **Budget and halt.** A run spends from `budget.run`. It won't start when the budget is spent or Ratchet is halted, and stops when either happens part way.

By default the result is only printed and saved. Add `post: comment` to also have it posted on the PR:

```yaml
workflows:
  pr:
    on: pr
    post: comment
    steps: [...]
```

- **What it posts.** One new comment per run, holding the result as printed. Ratchet posts it after saving the result. An earlier comment isn't edited.
- **Never a verdict.** `ratchet run` never approves, requests changes or merges, whatever the reviewers say. Agents can't post: Ratchet's own code does it with `gh`.
- **Failed runs.** A run that fails at a step still posts what it has. Nothing is posted when it stops before the first step, is interrupted or is halted.
- **If it can't post.** It says why and exits 1. The result stays in `.ratchet/state/runs/`.

A review step's `fallback` and `maxReviews` aren't used by a run.

| Exit code | When |
| --- | --- |
| 0 | Every step finished, every check passed and every reviewer approved |
| 3 | Every step finished, and a reviewer wants changes |
| 1 | The run couldn't finish or didn't start, or its comment couldn't be posted |

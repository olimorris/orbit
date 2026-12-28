# Named workflows

Run your own review of any PR in the repo, such as one a colleague opened:

```
$ orbit run pr 123
Fetching PR #123 (abc1234)...
Running context (report)...
Running security (review)...
context  report done
security review changes (medium risk)

...each step's result and findings...

Saved to .orbit/state/runs/<id>.json
```

`pr` is a **named workflow**: a short list of read-only steps under `workflows:` in `.orbit/workflow.yaml`. `123` is the PR's number. Its URL works too.

```yaml
workflows:
  pr:
    target: pr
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
| `target` | `pr`, required |
| `post` | `comment`, to [post the result on the PR](#posting-the-result), or unset (the default) |
| `steps` | A list with at least one step |
| A step's `kind` | `report` or `review` |
| A step's `name` | Defaults to its kind. Unique in the workflow |
| A report step | `agent`, `model`, `effort`, `instructions`, `checks` |
| A review step | `reviewers`, `instructions`, `checks`. With no `reviewers`, two run on the default agent. `fallback` and `maxReviews` do nothing here |

A workflow that breaks a rule stops Orbit launching, and `orbit doctor` says why.

## What happens in a run

It runs in the foreground, with no TUI or `orbit serve`. The result goes to stdout and the status lines to stderr, so `orbit run pr 123 > out.txt` keeps only the result.

- **Steps** run one at a time, in order. Each gets the PR, its diff and the earlier results. A review step's reviewers run side by side. A `changes` verdict doesn't stop the later steps.
- **Your files stay as they are.** Orbit reads the PR with `gh` and checks it out in a throwaway worktree, removed when the run ends.
- **Agents run in your checkout, read-only.** So the PR can't change the config or skills that review it. If a file or HEAD there changes during a step, even by you, the run stops.
- **Checks** run in the PR's worktree once the step's agents finish. A failing one stops the run. Nothing is installed there and `worktreeSetup` doesn't run, so a check installs what it needs.
- **Forks.** Checks run the PR's code, so Orbit refuses to run a workflow with checks on a PR from a fork.
- **Budget and halt.** A run spends from `budget.totalTokens`. It won't start when that's spent or Orbit is halted. `orbit halt` also stops a run part way, and a spent budget stops it before the next step.
- **The saved file** has the PR, each step's result, checks and tokens, and the exit code. A run that stops early saves the steps that ran.

| Exit code | When |
| --- | --- |
| 0 | Every step finished, every check passed and every reviewer approved |
| 3 | Every step finished, and a reviewer wants changes |
| 1 | The run couldn't start or finish, or its comment couldn't be posted |

## Posting the result

Add `post: comment`:

```yaml
workflows:
  pr:
    target: pr
    post: comment
    steps:
      - kind: review
```

Each run adds one new comment with the result as printed. Earlier comments aren't edited.

- **It's never a verdict.** `orbit run` doesn't approve, request changes or merge, whatever the reviewers say.
- **A run that fails at a step** still posts what it has. Nothing is posted when it stops before the first step, is interrupted or is halted.
- **If it can't post**, it says why. The result is still in the saved file.

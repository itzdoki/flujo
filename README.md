# flujo

Takes a Linear issue all the way to draft PRs. It is a TypeScript program that calls Claude Code in headless mode (`claude -p`) once per step. Each step is a fresh process, with its own model, effort and tools. Steps hand work to each other through files.

> AI computes. Code coordinates.

## Steps

| Phase | Who | Model / effort | Output |
|---|---|---|---|
| enrich | agent, read-only | sonnet / medium | `spec.md` and an estimate of tasks and files; or questions on Linear if something is too costly to assume. If the estimate exceeds `planLimits`, it stops before the plan |
| plan | agent, read-only | opus / high | `plan.json`: tasks (one per commit) and acceptance criteria as commands |
| implement | one agent per task | sonnet / xhigh | one commit per task; then runs the typecheck |
| check | code | — | typecheck, lint and tests of what was touched, plus the repo's `ci` commands |
| review | agent, read-only | opus / high; rounds that verify fixes, sonnet / high | findings; `blocker`/`major` ones go back to a fix agent |
| qa | code | — | runs the plan's commands; if they fail, fix and try again |
| release | agent + code | haiku / high | squashes the fixups, checks that each commit compiles on its own, pushes and opens a draft PR |
| qaNotes | agent | sonnet / high | manual test script as a comment on the issue |
| ci | code | — | waits up to 30 minutes for the PRs' GitHub checks and notifies if one fails; it does not fix the published PR |

The one who verifies never fixes. Every failure goes to a fix agent (sonnet / high), which corrects it with `git commit --fixup` on its task's commit. There is a cap on rounds (`maxFixRounds`); past it, the run ends as `failed`.

Lint only counts the errors the branch adds: errors that were already in the base branch are left as they are. Acceptance commands from the plan must start with one of the prefixes in `acceptanceAllow` (`config/flujo.json`); anything else is sent back to the plan.

### Brakes

A run stops as `stopped` and notifies when a person needs to look first:

- **Size**: if enrich's estimate or the plan exceeds `planLimits` (tasks, or files not counting tests), it stops before the plan or before implementing. Running `node src/cli.ts run <ISSUE>` by hand counts as reviewed and continues.
- **Lockfile**: if the branch changes `dependencies`, `devDependencies` or `optionalDependencies` without touching the lockfile, it stops after the task, after the fix or in check. To continue, update the lockfile in flujo's clone (for example `pnpm install --lockfile-only`), commit it as a fixup and run the issue again.

### Generated files

Files a repo generates with a script (an inventory, an index) are not left to the model. Each repo can declare `generate` commands with their commit message; flujo runs them in check and before squashing the fixups, and commits the result.

Models and efforts live in `config/flujo.json`. The repos it works on, with their commands, go in `~/.config/flujo/repos.json`, outside this repo.

## What it never does

- Merge, mark a PR as ready or request reviewers. PRs are born as drafts and stay that way.
- Touch production, databases, cloud CLIs or the network. Every call has an explicit deny: git commands that rewrite history or switch branches, `gh`, network tools and the common cloud and database CLIs. Add your own with `FLUJO_EXTRA_DENY` (see [Installation](#installation)).
- Work on a branch that already exists on GitHub.
- Touch your working copies. It uses its own clones in `~/.local/share/flujo/repos`.
- Load your `~/.claude/settings.json`. It runs with `--setting-sources project`, so it does not inherit your permissions or hooks.
- Take issues that are not assigned to you.

The only things it publishes: the branch, the draft PR, comments on the issue (questions or QA script) and the issue status. When it takes an issue it moves it to In Progress (its team's first "started" state), if it had not started yet; when it opens the PRs, to In Review (the "started" state with "review" in its name).

## Installation

1. Create a personal Linear API key (Settings → Security & access → Personal API keys) with the Read, Create and update issues (to move the issue to In Progress and In Review) and Create comments permissions, and save it:

   ```sh
   mkdir -p ~/.config/flujo
   printf 'LINEAR_API_KEY=lin_api_...\n' > ~/.config/flujo/env
   chmod 600 ~/.config/flujo/env
   ```

   Optional, in the same file:

   - `FLUJO_EXTRA_DENY=cmd1,cmd2`: more shell commands the agents may never run, such as your own cloud or deploy CLI.
   - `SLACK_WEBHOOK_URL=...` to also get notifications on Slack. Desktop notifications go through `notify-send`. It notifies when a run starts, finishes, leaves questions, hits a brake, pauses for the usage limit or fails, when a PR's CI fails, and when flujo itself crashes.

2. Declare your repos by copying the example and adjusting it:

   ```sh
   cp config/repos.example.json ~/.config/flujo/repos.json
   ```

   Each repo has its URL, its base branch and the install, typecheck, lint and test commands. `{files}` is replaced with the files the branch touched. `notes` goes into the prompt of the steps that work on that repo. `generate` is optional (see [Generated files](#generated-files)). `ci` is optional too: commands that otherwise only your CI runs (a ratchet, a pipeline-only rule). flujo runs them with the other branch checks, so a failure goes to the fix agent before the PR exists; `{base}` is replaced with the base branch ref, such as `origin/develop`.

3. Optional: your team's conventions (languages, style). They are appended to every step's prompt and override the defaults in `prompts/_base.md`, which are English everywhere:

   ```sh
   cp config/conventions.example.md ~/.config/flujo/conventions.md
   ```

4. Install dev dependencies: `npm install`.

5. The timer, which takes one issue every 30 minutes. `systemd/flujo-poll.timer` comes with an example schedule (weekdays, working hours): edit `OnCalendar` to your hours. `systemd/flujo-poll.service` assumes flujo lives in `~/Work/flujo`: adjust `WorkingDirectory` if you cloned it elsewhere.

   ```sh
   mkdir -p ~/.config/systemd/user
   ln -sf "$PWD"/systemd/flujo-poll.{service,timer} ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now flujo-poll.timer
   ```

   To keep it running with the session closed (but the computer on): `loginctl enable-linger $USER`.

## Usage

- **Hand it a task**: assign the issue to yourself and add the `flujo` label.
- `node src/cli.ts run ENG-123`: runs an issue by hand. Resumes where it left off.
- `node src/cli.ts run ENG-123 --until plan`: stops after a phase. Useful to review the spec and the plan before letting it implement.
- `node src/cli.ts run ENG-123 --fresh`: archives the previous run and starts from scratch.
- `node src/cli.ts run X-1 --issue-file issue.json`: local mode. Does not read or write Linear, does not push or open PRs.
- `node src/cli.ts status [ENG-123]`: status of the runs and their log.
- `node src/cli.ts watch ENG-123 [--once]`: shows a run as a table (step, model, duration, turns, cost) and refreshes every 5 seconds until it ends. `--once` prints it once.
- `node src/cli.ts poll`: what the timer runs: takes the next pending issue from Linear. Only one flujo runs at a time; if another is running, it exits.
- `node src/cli.ts review-poll [--dry]`: reviews other people's PRs (see [Reviewing other people's PRs](#reviewing-other-peoples-prs)).

States: `running`, `blocked` (left questions; resumes when there is new activity on the issue), `paused` (usage limit; resumes on the next cycle), `stopped` (`--until`), `failed` (waits for a person) and `done`.

Everything is kept in `~/.local/share/flujo/runs/<ISSUE>/`: the state, the log, the spec, the plan, the diffs, the review, the acceptance results and every model call with its prompt and cost (`calls/`).

## Reviewing other people's PRs

`node src/cli.ts review-poll` runs hourly (its own timer) and reviews the open, non-draft PRs of a list of teammates. It is separate from the issue flow and uses its own lock, so both can run at the same time.

It reviews a PR when:

- you have not reviewed it yet;
- it has new commits since your last review;
- someone else replied to your review or commented after it;
- your last review was held for CI, and the checks are now green.

CI decides how it reviews. While checks are still running it waits for the next hour. With failing checks it never approves: it leaves a comment instead. A request for changes is posted either way.

The PRs found in one pass are reviewed in read-only model calls, with PRs of the same ticket batched together, one verdict per PR. The model sees the diff, a checkout of the PR and the conversation, and replies new since your last review are marked `[new]`. Other open PRs of the same ticket (the ID in the title, like `ENG-123`) are given as context, so a PR is not judged without its siblings. The verdict is posted with your `gh` login as a review (approve, comment or request changes), with inline comments when they apply, and ends with a footer. If the PR moved while the model was working, it is left for the next hour.

Setup: copy `config/review.example.json` to `~/.config/flujo/review.json` and fill in the GitHub org and the logins to review. Your own login is ignored. The footer is optional; the default is `_Automatic review by flujo: nobody is watching live._`:

```json
{ "org": "your-org", "authors": ["teammate-login"], "footer": "_Automatic review._" }
```

`node src/cli.ts review-poll --dry` does everything except posting: it prints what it would post. Do a `--dry` first.

It uses its own clones, in `~/.local/share/flujo/review-repos`, and never touches your working copies. Each pass is a run called `review-<YYYYMMDD-HH>`, so its cost shows up in `flujo status`.

What it never does: push, edit or merge anything, or review its own login's PRs or drafts. The only thing it publishes is the review.

To enable it (this starts posting reviews, so try `--dry` and one manual run first):

```bash
ln -sf "$PWD"/systemd/flujo-review-poll.{service,timer} ~/.config/systemd/user/
systemctl --user enable --now flujo-review-poll.timer
```

## Every mistake is fixed once

When a step gets something wrong, do not just fix the code: add a lesson to the step that failed.

```sh
node src/cli.ts lesson implement "In api, new repositories come with their integration spec, not just unit tests"
```

The lesson is saved in `lessons/<step>.md` and goes into that step's prompt on every following run. If a problem keeps coming back, the fix goes in the prompt (`prompts/`) or in the flujo code.

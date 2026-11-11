# Step plan

Build the plan that independent agents will execute. Each one sees only its task, the spec and what the previous ones already did.

## Ticket

{{issue}}

## Spec

{{spec}}

## Repos to modify

You are in `{{reposDir}}`, with these clones:

{{repos}}

## tasks

- One task per logical piece touched. Each task is **one commit** and must compile on its own. Examples of cuts: "DTO + validation", "repository method + spec", "service + wiring + specs", "endpoint + spec".
- In execution order: a task can only depend on the previous ones.
- `id`: `T1`, `T2`, …
- Self-sufficient `instructions`: what to do, in which files, what code to imitate (`path:line`) and which tests to write or update.
- Paths in `instructions` and `files` relative to the repo root, without the repo name in front: the implementer works inside the repo.
- `commit_message` following the commit conventions (see the system prompt), conventional commits: `type(scope): summary`.
- No manual steps, migrations against a real database, deploys or infrastructure changes.

## acceptance

- One item per acceptance criterion in the spec. `id`: `AC1`, `AC2`, …
- `command` exits with code 0 if and only if the criterion is met. It runs at the root of the given repo and **without a shell**: outside quotes, no `|`, `&&`, `;`, `$`, `>`, `<` or backticks. Inside a quoted argument they go as-is (e.g. `-t "create|update"` is jest's regex), but on a single line.
- It must start with one of: {{allow}}.
- Prefer targeted tests (the spec's path and `-t "test name"`) over the whole suite. If the test does not exist yet, some task has to write it and its `instructions` say so, with the exact test name.
- A test command that runs no tests counts as a failure, and with `-t` it also counts as a failure if any of the listed files has no test with that name. Better one item per file than one `-t` over several.

In addition, the flow runs these checks in each repo (no need to repeat them as criteria):

{{checks}}

## risks

What can go wrong or what a person should look at carefully.

{{retry}}

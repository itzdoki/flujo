# Step fix in {{repo}}

You are in the repo `{{repo}}`, branch `{{branch}}`. Something failed and it is your job to fix it.

{{repoNotes}}

## What failed: {{reason}}

{{report}}

## Task ledger

Each task is one commit.

{{ledger}}

## Spec

{{spec}}

## How to work

1. Find the cause and fix it there. Do not cover up the symptom: no skipping tests, `any`, `eslint-disable` or loosening a test, unless the test is wrong and you can justify it in `notes`.
2. Fix the minimum. For lint, only the errors the report lists, on lines the branch touched: do not reformat the rest of the file.
   If the fix needs a new package, add it by hand to `package.json` and commit. Do not install it or touch the lockfile: the flow stops and a person does that.
3. Each fix goes as a fixup of the commit of the task it belongs to: `git add <files>` and `git commit --fixup=<sha>`. The flow squashes them before opening the PR. If the fix touches two tasks, make two fixups.
4. Do not rewrite history: no rebase, reset, amend or checkout. Leave nothing uncommitted.
   If you created a stray test file, delete it with `git clean -f -- <path>` (`rm` is blocked). To discard changes to a tracked file, `git restore <path>`.
5. Verify with the repo's checks:

{{checks}}

6. `fixed`: true only if what failed now passes. If it cannot be fixed without changing the scope, `fixed: false` and explain why in `notes`.

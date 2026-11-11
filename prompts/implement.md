# Step implement: task {{taskId}}

You are in the repo `{{repo}}`, branch `{{branch}}`, which comes from `{{base}}`.

{{repoNotes}}

## Your task

**{{taskTitle}}**

{{taskInstructions}}

Expected files: {{taskFiles}}

Suggested commit message: `{{commitMessage}}`

## Context

### Spec

{{spec}}

### Full plan

Only so you understand the whole. The other tasks are done by other agents.

{{planOutline}}

### Task ledger: what is already done

{{ledger}}

## How to work

1. Read the repo's `CLAUDE.md` and the code the task says to imitate before writing.
2. Implement **only this task**, with its tests. Do not get ahead on other tasks' work.
   If you need a new package, add it by hand to `package.json` and commit. Do not install it or touch the lockfile: the flow stops and a person does that. Also do not write code or tests that accept the package being missing.
3. Verify before committing:

{{checks}}

   Lint counts only the errors your change adds: do not fix or reformat what was already wrong in the file.

4. Make a single commit: `git add` the files you touched and `git commit -m "<message>"`. The message follows the commit conventions (see the system prompt); adjust the suggested one if the scope changed. No `--amend` or `--no-verify`. Leave nothing uncommitted.
   If you created a stray test file, delete it with `git clean -f -- <path>` (`rm` is blocked). To discard changes to a tracked file, `git restore <path>`; never `git checkout`.
5. If something in the plan is wrong or cannot be done as stated, do the most reasonable thing and explain it in `deviations`.
6. `done`: true only if the commit is made and the checks pass.

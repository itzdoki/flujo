# Step release: PR for {{repo}}

Write the title and description of the PR, in the language the team conventions ask for (see the system prompt).

## Title

`type(scope): what changes, in plain language ({{issueId}})`. Examples:

- `feat(reports): export the customer base as xlsx (ENG-913)`
- `fix(devices): unlock always queries the device service before responding (ENG-906)`

## Description

- First line: `Closes {{issueId}}.` and one or two sentences of context on why this change exists.
- `## What it does`: concrete bullets, with endpoints, classes or files in `code`.
- `## Tests`: which tests were added and what was run, with the results below.
- `## For review`: only if there are assumptions, deviations from the plan or open observations from the automated review.
- The first line and the section headings above are the structure, not literal text: write them in the same language as the rest of the description.
- Concrete and plain, no filler. Do not add a footer or signature.

## Send the code

Describe the code as it ended up in the final diff, not what the spec proposed. The implementers' notes were written before the fixes and may be stale. If the spec or the notes contradict the diff, the diff wins: do not mention what the diff does not show.

Final diff against the base, after squashing the fixups: `{{diffFile}}`. Read it before writing.

The flow's checks passed on the final branch: {{checksPassed}}.

## Material

Ticket: {{issueId}}, {{issueTitle}}

### Spec

{{spec}}

### Commits

{{commits}}

### Deviations reported by the implementers

{{deviations}}

### Acceptance criteria run

{{acceptance}}

### Open observations from the automated review

{{openFindings}}

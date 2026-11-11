# Step qa-notes

Write the manual test script for {{issueId}}. It goes as a comment on the Linear issue and a person uses it to test in dev. Write it in the language the team conventions ask for (see the system prompt).

Open with one line saying that flujo left the PRs as drafts, followed by the list of PRs exactly as given under «PRs», with their links.

- **Before starting**: data, flags, user or role, and in which environment.
- **Steps**: numbered, each with its expected result.
- **Edge cases** worth testing by hand.
- **What the tests do not cover**: UI, real integrations, production data.

Only what applies to this change. Concrete, no filler. Markdown that Linear renders well.

## Material

### Spec

{{spec}}

### PRs

{{prs}}

### Commits

{{commits}}

### Acceptance criteria run

{{acceptance}}

const API = 'https://api.linear.app/graphql';

export type Issue = {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  branchName: string;
  updatedAt: string;
  state: { name: string; type: string };
  assignee: { id: string; name: string; isMe: boolean } | null;
  labels: { nodes: { name: string }[] };
  project: { name: string } | null;
  parent: { identifier: string; title: string; description: string | null } | null;
  children: { nodes: { identifier: string; title: string; description: string | null; state: { name: string } }[] };
  comments: { nodes: { body: string; createdAt: string; user: { name: string } | null }[] };
  attachments: { nodes: { title: string; url: string }[] };
};

const ISSUE_FIELDS = `
  id identifier title description url branchName updatedAt
  state { name type }
  assignee { id name isMe }
  labels { nodes { name } }
  project { name }
  parent { identifier title description }
  children { nodes { identifier title description state { name } } }
  comments(first: 100) { nodes { body createdAt user { name } } }
  attachments { nodes { title url } }
`;

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new Error('missing LINEAR_API_KEY (put it in ~/.config/flujo/env, see README)');
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: key },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (!res.ok || body.errors?.length) {
    throw new Error(`Linear: ${body.errors?.map((e) => e.message).join('; ') ?? `HTTP ${res.status}`}`);
  }
  return body.data as T;
}

export async function getIssue(identifier: string): Promise<Issue> {
  const data = await gql<{ issue: Issue }>(`query ($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, {
    id: identifier,
  });
  return data.issue;
}

// The inbox: open issues assigned to the API key owner, with the flujo label.
export async function queuedIssues(label: string): Promise<{ identifier: string; updatedAt: string }[]> {
  const data = await gql<{ issues: { nodes: { identifier: string; updatedAt: string }[] } }>(
    `query ($label: String!) {
      issues(first: 25, orderBy: createdAt, filter: {
        assignee: { isMe: { eq: true } }
        labels: { some: { name: { eqIgnoreCase: $label } } }
        state: { type: { nin: ["completed", "canceled"] } }
      }) { nodes { identifier updatedAt } }
    }`,
    { label },
  );
  return data.issues.nodes;
}

export async function comment(issueId: string, body: string): Promise<void> {
  await gql(`mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, {
    input: { issueId, body },
  });
}

async function startedStates(issueId: string): Promise<{ id: string; name: string }[]> {
  const data = await gql<{ issue: { team: { states: { nodes: { id: string; name: string; position: number }[] } } } }>(
    `query ($id: String!) {
      issue(id: $id) { team { states(filter: { type: { eq: "started" } }) { nodes { id name position } } } }
    }`,
    { id: issueId },
  );
  return data.issue.team.states.nodes.sort((a, b) => a.position - b.position);
}

async function setState(issueId: string, stateId: string): Promise<void> {
  await gql(`mutation ($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, {
    id: issueId,
    input: { stateId },
  });
}

// Moves the issue to the first "started" state of its team (In Progress), only if it has not started yet:
// it does not pull it out of In Review or any other state a person set.
export async function markStarted(issue: Issue): Promise<string | undefined> {
  if (!['triage', 'backlog', 'unstarted'].includes(issue.state.type)) return undefined;
  const started = (await startedStates(issue.id))[0];
  if (!started) return undefined;
  await setState(issue.id, started.id);
  return started.name;
}

// When done, moves it to the review "started" state (In Review). If the team has none, or the issue
// is already closed, it leaves it alone.
export async function markInReview(issue: Issue): Promise<string | undefined> {
  if (['completed', 'canceled'].includes(issue.state.type)) return undefined;
  const review = (await startedStates(issue.id)).find((s) => /review/i.test(s.name));
  if (!review) return undefined;
  await setState(issue.id, review.id);
  return review.name;
}

export function issueMarkdown(i: Issue): string {
  const indent = (s: string) => s.trim().replaceAll('\n', '\n  ');
  const lines = [
    `**${i.identifier}: ${i.title}**`,
    `Status: ${i.state.name}${i.project ? ` · Project: ${i.project.name}` : ''} · ${i.url}`,
    '',
    i.description?.trim() || '(no description)',
  ];
  if (i.parent) {
    lines.push('', `### Parent issue: ${i.parent.identifier} — ${i.parent.title}`, '', i.parent.description?.trim() ?? '');
  }
  if (i.children.nodes.length) {
    lines.push('', '### Sub-issues');
    for (const c of i.children.nodes) {
      lines.push(`- ${c.identifier} [${c.state.name}] ${c.title}${c.description ? `\n  ${indent(c.description)}` : ''}`);
    }
  }
  if (i.comments.nodes.length) {
    lines.push('', '### Comments');
    const sorted = [...i.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const c of sorted) lines.push(`- **${c.user?.name ?? 'bot'}** (${c.createdAt.slice(0, 10)}): ${indent(c.body)}`);
  }
  if (i.attachments.nodes.length) {
    lines.push('', '### Links', ...i.attachments.nodes.map((a) => `- ${a.title}: ${a.url}`));
  }
  return lines.join('\n');
}

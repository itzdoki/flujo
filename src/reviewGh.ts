import type { CiCheck } from './github.ts';
import { foldComments } from './reviewDecide.ts';
import type { GhComment, GhReview, InlineComment, PrSnapshot } from './reviewDecide.ts';
import { exec, sh } from './sh.ts';

export async function ghLogin(): Promise<string> {
  return (await exec('gh', ['api', 'user', '--jq', '.login'])).trim();
}

export async function searchOpenPrs(org: string, author: string): Promise<{ repo: string; number: number; url: string }[]> {
  const out = await exec('gh', [
    'search', 'prs', '--owner', org, '--author', author, '--state', 'open', '--draft=false', '--limit', '100',
    '--json', 'repository,number,url',
  ]);
  const prs = JSON.parse(out) as { repository: { name: string }; number: number; url: string }[];
  return prs.map((p) => ({ repo: p.repository.name, number: p.number, url: p.url }));
}

// --slurp wraps the pages of a paginated list in one array, so more than one page still parses.
async function ghList<T>(path: string): Promise<T[]> {
  const out = await exec('gh', ['api', '--paginate', '--slurp', path]);
  return (JSON.parse(out) as T[][]).flat();
}

const GHOST = { login: 'ghost', type: 'User' };
type Raw = { user: { login: string; type: string } | null; body: string; created_at: string; path?: string; line?: number | null };

export async function snapshot(org: string, repo: string, number: number): Promise<PrSnapshot> {
  const url = `https://github.com/${org}/${repo}/pull/${number}`;
  const api = `repos/${org}/${repo}`;
  const view = JSON.parse(
    await exec('gh', ['pr', 'view', url, '--json', 'title,body,author,baseRefName,headRefOid,mergeable,isDraft,commits']),
  ) as {
    title: string; body: string; author: { login: string }; baseRefName: string; headRefOid: string; mergeable: string; isDraft: boolean;
    commits: { oid: string; messageHeadline: string; committedDate: string }[];
  };
  const [reviews, issueComments, inlineComments] = await Promise.all([
    ghList<Omit<GhReview, 'user'> & { user: GhReview['user'] | null }>(`${api}/pulls/${number}/reviews`),
    ghList<Raw>(`${api}/issues/${number}/comments`),
    ghList<Raw>(`${api}/pulls/${number}/comments`),
  ]);
  const checks = await prChecks(org, repo, number);
  const comments: GhComment[] = [...issueComments, ...inlineComments].map((c) => ({
    user: c.user ?? GHOST,
    body: c.body,
    created_at: c.created_at,
    ...(c.path ? { path: c.path, line: c.line ?? null } : {}),
  }));
  return {
    repo, number, url, title: view.title, body: view.body, author: view.author.login, base: view.baseRefName,
    head: view.headRefOid, headCommittedAt: view.commits.at(-1)?.committedDate ?? '', mergeable: view.mergeable, isDraft: view.isDraft,
    commits: view.commits.map((c) => `${c.oid.slice(0, 7)} ${c.messageHeadline}`),
    reviews: reviews.map((r) => ({ ...r, user: r.user ?? GHOST })), comments, checks,
  };
}

export async function prChecks(org: string, repo: string, number: number): Promise<CiCheck[]> {
  const url = `https://github.com/${org}/${repo}/pull/${number}`;
  // gh exits 8 while checks are pending and fails with "no checks reported" when there are none; stdout is only JSON in the first case.
  const res = await sh('gh', ['pr', 'checks', url, '--json', 'name,bucket,link']);
  try {
    return JSON.parse(res.stdout) as CiCheck[];
  } catch {
    // Only "no checks reported" means no checks; any other failure must not look like green CI.
    if (!res.stderr.includes('no checks reported')) {
      throw new Error(`gh pr checks ${url} → exit ${res.code}\n${(res.stderr || res.stdout).slice(-2000)}`);
    }
    return [];
  }
}

export async function prHead(org: string, repo: string, number: number): Promise<string> {
  return (await exec('gh', ['api', `repos/${org}/${repo}/pulls/${number}`, '--jq', '.head.sha'])).trim();
}

export async function postReview(
  org: string, repo: string, number: number,
  review: { commit_id: string; event: string; body: string; comments: InlineComment[] },
): Promise<'posted' | 'folded'> {
  const post = (payload: object) =>
    sh('gh', ['api', '-X', 'POST', `repos/${org}/${repo}/pulls/${number}/reviews`, '--input', '-'], { input: JSON.stringify(payload) });
  const { commit_id, event, body, comments } = review;
  const res = await post({ commit_id, event, body, comments: comments.map((c) => ({ ...c, side: 'RIGHT' })) });
  if (res.code === 0) return 'posted';
  const err = res.stderr || res.stdout;
  // 422: an inline comment points at a line outside the diff, so keep its text in the body instead.
  if (!comments.length || !err.includes('422')) throw new Error(`gh api POST reviews → exit ${res.code}\n${err.slice(-2000)}`);
  const retry = await post({ commit_id, event, body: foldComments(body, comments), comments: [] });
  if (retry.code !== 0) throw new Error(`gh api POST reviews (folded) → exit ${retry.code}\n${(retry.stderr || retry.stdout).slice(-2000)}`);
  return 'folded';
}

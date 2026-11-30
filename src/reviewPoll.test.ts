import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrSnapshot } from './reviewDecide.ts';
import { renderPrBlock } from './reviewPoll.ts';

const user = (login: string, type = 'User') => ({ login, type });
const pr: PrSnapshot = {
  repo: 'r', number: 1, url: 'u', title: 't', body: '', author: 'dev', base: 'main', head: 'h2',
  headCommittedAt: '2026-01-01T09:00:00Z', mergeable: 'MERGEABLE', isDraft: false, commits: ['h2 x'], checks: [],
  reviews: [{ user: user('me'), state: 'COMMENTED', body: 'owner review', commit_id: 'h1', submitted_at: '2026-01-01T10:00:00Z' }],
  comments: [
    { user: user('dev'), body: 'before', created_at: '2026-01-01T09:30:00Z' },
    { user: user('dev'), body: 'after', created_at: '2026-01-01T11:00:00Z', path: 'a.ts', line: 3 },
    { user: user('ci', 'Bot'), body: 'bot', created_at: '2026-01-01T11:30:00Z' },
    { user: user('me'), body: 'owner later', created_at: '2026-01-01T12:00:00Z' },
    { user: user('dev'), body: 'latest', created_at: '2026-01-01T13:00:00Z' },
  ],
};
const files = { worktree: '/wt', diff: '/d.diff', bytes: 1 };

test('renderPrBlock marks only replies after the owner last activity as new', () => {
  const lines = renderPrBlock(pr, 'me', 'ok', files).split('\n').filter((l) => l.startsWith('- 2026') || l.startsWith('- [new]'));
  assert.deepEqual(lines.map((l) => l.startsWith('- [new]')), [false, false, false, false, false, true]);
  assert.match(lines[2], /inline a\.ts:3/);
});

test('renderPrBlock marks everything from others as new when the owner never took part', () => {
  const block = renderPrBlock({ ...pr, reviews: [], comments: pr.comments.slice(0, 2) }, 'me', 'ok', files);
  assert.equal(block.match(/\[new\]/g)?.length, 2);
});

test('renderPrBlock leaves out reviews from others without text', () => {
  const bare = { user: user('dev'), state: 'APPROVED', body: '', commit_id: 'h2', submitted_at: '2026-01-01T14:00:00Z' };
  const block = renderPrBlock({ ...pr, reviews: [...pr.reviews, bare] }, 'me', 'ok', files);
  assert.doesNotMatch(block, /review APPROVED/);
  assert.equal(block.match(/\[new\]/g)?.length, 1);
});

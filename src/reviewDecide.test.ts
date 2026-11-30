import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  batches, CI_HOLD_MARK, ciGate, finalEvent, foldComments, matchVerdicts, needsReview, ticketId,
  type GhComment, type GhReview, type PrSnapshot,
} from './reviewDecide.ts';

const user = (login: string, type = 'User') => ({ login, type });
const review = (patch: Partial<GhReview> = {}): GhReview => ({
  user: user('me'), state: 'COMMENTED', body: '', commit_id: 'h2', submitted_at: '2026-01-01T10:00:00Z', ...patch,
});
const comment = (patch: Partial<GhComment> = {}): GhComment => ({
  user: user('dev'), body: 'hi', created_at: '2026-01-01T11:00:00Z', ...patch,
});
const check = (bucket: string) => ({ name: bucket, bucket, link: '' });
function snap(patch: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo: 'o/r', number: 1, url: 'u', title: 't', body: '', author: 'dev', base: 'main', head: 'h2',
    headCommittedAt: '2026-01-01T09:00:00Z', mergeable: 'MERGEABLE', isDraft: false, commits: ['h1', 'h2'],
    reviews: [], comments: [], checks: [], ...patch,
  };
}

test('needsReview: never reviewed, PENDING owner review ignored', () => {
  assert.equal(needsReview(snap(), 'me'), 'never');
  assert.equal(needsReview(snap({ reviews: [review({ state: 'PENDING' })] }), 'me'), 'never');
});

test('needsReview: new commits since owner review', () => {
  assert.equal(needsReview(snap({ reviews: [review({ commit_id: 'h1' })] }), 'me'), 'new-commits');
});

test('needsReview: replies', () => {
  const reviews = [review()];
  assert.equal(needsReview(snap({ reviews, comments: [comment()] }), 'me'), 'new-replies');
  const owner = comment({ user: user('me'), created_at: '2026-01-01T12:00:00Z' });
  assert.equal(needsReview(snap({ reviews, comments: [comment(), owner] }), 'me'), undefined);
  assert.equal(needsReview(snap({ reviews, comments: [comment({ user: user('ci', 'Bot') })] }), 'me'), undefined);
  const withBody = review({ user: user('dev'), body: 'fixed', submitted_at: '2026-01-01T11:00:00Z' });
  assert.equal(needsReview(snap({ reviews: [...reviews, withBody] }), 'me'), 'new-replies');
});

test('needsReview: ci-green after a CI hold', () => {
  const reviews = [review({ body: `wait ${CI_HOLD_MARK}` })];
  assert.equal(needsReview(snap({ reviews, checks: [check('pass'), check('skipping')] }), 'me'), 'ci-green');
  assert.equal(needsReview(snap({ reviews, checks: [check('pass'), check('fail')] }), 'me'), undefined);
});

test('needsReview: nothing newer', () => {
  assert.equal(needsReview(snap({ reviews: [review()] }), 'me'), undefined);
});

test('ciGate', () => {
  const now = new Date('2026-01-01T10:00:00Z');
  assert.equal(ciGate([], '2026-01-01T09:00:00Z', now), 'ok');
  assert.equal(ciGate([], '2026-01-01T09:55:00Z', now), 'wait');
  assert.equal(ciGate([], '2026-01-01T09:45:00Z', now), 'ok');
  assert.equal(ciGate([check('cancel')], '2026-01-01T09:00:00Z', now), 'hold');
  assert.equal(ciGate([check('skipping')], '2026-01-01T09:00:00Z', now), 'ok');
  assert.equal(ciGate([check('pass'), check('fail')], '2026-01-01T09:00:00Z', now), 'hold');
  assert.equal(ciGate([check('pending')], '2026-01-01T09:00:00Z', now), 'wait');
  assert.equal(ciGate([check('pending')], '2026-01-01T06:59:00Z', now), 'hold');
});

test('finalEvent', () => {
  assert.deepEqual(finalEvent('approve', 'hold'), { event: 'COMMENT', held: true });
  assert.deepEqual(finalEvent('comment', 'hold'), { event: 'COMMENT', held: true });
  assert.deepEqual(finalEvent('approve', 'ok'), { event: 'APPROVE', held: false });
  assert.deepEqual(finalEvent('request_changes', 'hold'), { event: 'REQUEST_CHANGES', held: false });
  assert.deepEqual(finalEvent('comment', 'ok'), { event: 'COMMENT', held: false });
});

test('ticketId', () => {
  assert.equal(ticketId('feat(x): thing (ABC-123)'), 'ABC-123');
  assert.equal(ticketId('chore: bump'), undefined);
});

test('batches', () => {
  const it = (k: string, n: number) => ({ k, n });
  const [a1, a2, b, none] = [it('A', 100), it('A', 100), it('B', 150), it('', 50)];
  const key = (t: { k: string }) => t.k || Math.random().toString();
  assert.deepEqual(batches([a1, b, a2, none], key, (t) => t.n, 250), [[a1, a2], [b, none]]);
  const big = [it('X', 200), it('X', 200)];
  assert.deepEqual(batches([...big, none], key, (t) => t.n, 250), [big, [none]]);
});

test('matchVerdicts', () => {
  const p1 = snap({ number: 1 });
  const p2 = snap({ number: 2 });
  const v = (repo: string, number: number, body: string) => ({ repo, number, verdict: 'comment' as const, body, comments: [] });
  const r = matchVerdicts([p1, p2], [v('o/r', 1, 'first'), v('o/r', 1, 'dup'), v('x/y', 9, 'unknown')]);
  assert.equal(r.matched.length, 1);
  assert.equal(r.matched[0][1].body, 'first');
  assert.deepEqual(r.missing, [p2]);
});

test('foldComments', () => {
  assert.equal(foldComments('x', [{ path: 'a.ts', line: 3, body: 'y' }]), 'x\n\n- `a.ts:3` y');
  assert.equal(foldComments('x', []), 'x');
});

test('ciGate holds when the head commit date is unreadable', () => {
  assert.equal(ciGate([], '', new Date()), 'hold');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runId } from './run.ts';

test('runId uppercases issue ids but keeps review-poll run ids', () => {
  assert.equal(runId('eng-12'), 'ENG-12');
  assert.equal(runId('review-20261130-09'), 'review-20261130-09');
  assert.equal(runId('REVIEW-20261130-09'), 'REVIEW-20261130-09');
  assert.equal(runId(undefined), undefined);
});

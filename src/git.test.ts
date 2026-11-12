import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixupAsFix, squashFixups } from './git.ts';
import { exec } from './sh.ts';

async function repoWith(steps: [subject: string, content: string, fixupOf?: string][]) {
  const cwd = mkdtempSync(join(tmpdir(), 'flujo-git-'));
  const run = (...args: string[]) => exec('git', args, { cwd });
  await run('init', '--quiet', '-b', 'feature');
  await run('config', 'user.email', 'test@example.com');
  await run('config', 'user.name', 'test');
  await run('commit', '--quiet', '--allow-empty', '-m', 'base');
  const base = (await run('rev-parse', 'HEAD')).trim();
  for (const [subject, content, fixupOf] of steps) {
    writeFileSync(join(cwd, 'job.ts'), content);
    await run('add', 'job.ts');
    if (fixupOf) await run('commit', '--quiet', '--fixup', (await run('log', '--format=%H', '--fixed-strings', '--grep', fixupOf, '-1')).trim());
    else await run('commit', '--quiet', '-m', subject);
  }
  return { cwd, base, run, done: () => rmSync(cwd, { recursive: true, force: true }) };
}

const subjects = async (run: (...a: string[]) => Promise<string>, base: string) =>
  (await run('log', '--reverse', '--format=%s', `${base}..HEAD`)).trim().split('\n');

test('a fixup that applies is squashed into its commit', async () => {
  const r = await repoWith([
    // Far apart lines: the fixup applies on the job's commit without touching what `other` changed.
    ['feat(x): job', 'a\n1\n2\n3\n4\n5\n6\nz\n'],
    ['feat(x): other', 'a\n1\n2\n3\n4\n5\n6\nz2\n'],
    ['', 'a2\n1\n2\n3\n4\n5\n6\nz2\n', 'feat(x): job'],
  ]);
  try {
    assert.equal(await squashFixups(r.cwd, r.base), true);
    assert.deepEqual(await subjects(r.run, r.base), ['feat(x): job', 'feat(x): other']);
  } finally {
    r.done();
  }
});

test('a fixup that conflicts stays as its own fix commit, same tree and branch', async () => {
  // The validation task rewrote the lines the job's fixup touches, as in a real run.
  const r = await repoWith([
    ['feat(x): job', 'job\n'],
    ['feat(x): validation', 'job\nvalidation\n'],
    ['', 'job retries\nvalidation\n', 'feat(x): job'],
  ]);
  try {
    const tree = (await r.run('rev-parse', 'HEAD^{tree}')).trim();
    assert.equal(await squashFixups(r.cwd, r.base), false);
    assert.deepEqual(await subjects(r.run, r.base), ['feat(x): job', 'feat(x): validation', 'fix(x): review follow-up to job']);
    assert.equal((await r.run('rev-parse', 'HEAD^{tree}')).trim(), tree);
    assert.equal((await r.run('rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'feature');
    assert.equal((await r.run('status', '--porcelain')).trim(), '');
  } finally {
    r.done();
  }
});

test('fixupAsFix keeps the scope and the body', () => {
  assert.equal(fixupAsFix('fixup! feat(jobs): backfill\n\nwhy'), 'fix(jobs): review follow-up to backfill\n\nwhy');
  assert.equal(fixupAsFix('fixup! fixup! docs: notes'), 'fix: review follow-up to notes');
  assert.equal(fixupAsFix('fixup! Something odd'), 'fix: review follow-up to Something odd');
});

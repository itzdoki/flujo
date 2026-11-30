import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { REVIEW_REPOS_DIR } from './config.ts';
import type { PrSnapshot } from './reviewDecide.ts';
import { exec, sh } from './sh.ts';

const WT_DIR = join(REVIEW_REPOS_DIR, '.wt');

// Separate clones, never the user's own checkouts: a review can't disturb work in progress.
export async function prepareWorktree(org: string, pr: PrSnapshot): Promise<string> {
  const clone = join(REVIEW_REPOS_DIR, pr.repo);
  // A directory without .git is the leftover of a killed clone: start over.
  if (!existsSync(join(clone, '.git'))) {
    await rm(clone, { recursive: true, force: true });
    await mkdir(REVIEW_REPOS_DIR, { recursive: true });
    await exec('gh', ['repo', 'clone', `${org}/${pr.repo}`, clone, '--', '--quiet']);
  }
  await exec('git', ['fetch', '--quiet', 'origin', pr.base, `pull/${pr.number}/head`], { cwd: clone });
  const path = join(WT_DIR, `${pr.repo}-${pr.number}`);
  // A killed run can leave the directory without git's bookkeeping, so delete it and prune instead of trusting `worktree remove`.
  await rm(path, { recursive: true, force: true });
  await exec('git', ['worktree', 'prune'], { cwd: clone });
  await mkdir(WT_DIR, { recursive: true });
  await exec('git', ['worktree', 'add', '--detach', '--force', path, pr.head], { cwd: clone });
  return path;
}

export async function writeDiffs(
  pr: PrSnapshot,
  sinceSha: string | undefined,
  outDir: string,
): Promise<{ diff: string; since?: string; bytes: number }> {
  const cwd = join(REVIEW_REPOS_DIR, pr.repo);
  await mkdir(outDir, { recursive: true });
  const diff = join(outDir, `${pr.repo}-${pr.number}.diff`);
  // --output writes straight to disk: a huge diff never goes through memory.
  await exec('git', ['diff', `--output=${diff}`, `origin/${pr.base}...${pr.head}`], { cwd });
  const out: { diff: string; since?: string; bytes: number } = { diff, bytes: (await stat(diff)).size };
  // After a force-push the old reviewed commit may be gone: then there is no incremental diff, only the full one.
  if (sinceSha && (await sh('git', ['cat-file', '-e', `${sinceSha}^{commit}`], { cwd })).code === 0) {
    const since = join(outDir, `${pr.repo}-${pr.number}.since.diff`);
    await exec('git', ['diff', `--output=${since}`, sinceSha, pr.head], { cwd });
    out.since = since;
  }
  return out;
}

export async function cleanWorktrees(): Promise<void> {
  if (!existsSync(REVIEW_REPOS_DIR)) return;
  await rm(WT_DIR, { recursive: true, force: true });
  for (const e of await readdir(REVIEW_REPOS_DIR, { withFileTypes: true })) {
    const dir = join(REVIEW_REPOS_DIR, e.name);
    if (e.isDirectory() && existsSync(join(dir, '.git'))) await sh('git', ['worktree', 'prune'], { cwd: dir });
  }
}

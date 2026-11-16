import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoConfig, repoDir } from './config.ts';
import { bash, exec, sh, tail } from './sh.ts';

const git = (repo: string, ...args: string[]) => exec('git', args, { cwd: repoDir(repo) });

const lines = (text: string) => text.split('\n').filter(Boolean);

export function baseRef(repo: string): string {
  return `origin/${repoConfig(repo).base}`;
}

export async function syncRepo(repo: string): Promise<void> {
  const dir = repoDir(repo);
  if (!existsSync(join(dir, '.git'))) await exec('git', ['clone', '--quiet', repoConfig(repo).url, dir]);
  else await git(repo, 'fetch', '--quiet', '--prune', 'origin');
}

// The clones belong to flujo: discarding leftovers from an interrupted attempt does not overwrite anyone's work.
export async function resetWorkTree(repo: string): Promise<void> {
  try {
    await git(repo, 'reset', '--hard', '--quiet');
  } catch {
    // A broken index (pointing to objects that do not exist, APP-324 16/11) blocks the reset: rebuild it from HEAD.
    rmSync(join(repoDir(repo), '.git', 'index'), { force: true });
    await git(repo, 'reset', '--hard', '--quiet');
  }
  await git(repo, 'clean', '-fdq');
}

export async function checkoutBase(repo: string): Promise<void> {
  await resetWorkTree(repo);
  await git(repo, 'checkout', '--quiet', '--detach', baseRef(repo));
}

export async function remoteBranchExists(repo: string, branch: string): Promise<boolean> {
  const res = await sh('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: repoDir(repo) });
  return res.code === 0;
}

export async function prepareBranch(repo: string, branch: string): Promise<void> {
  await resetWorkTree(repo);
  const local = await sh('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoDir(repo) });
  if (local.code === 0) await git(repo, 'checkout', '--quiet', branch);
  else await git(repo, 'checkout', '--quiet', '--no-track', '-b', branch, baseRef(repo));
}

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json'];
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

// Reinstalls only if the lockfile changed since the last install.
export async function installDeps(repo: string): Promise<void> {
  const dir = repoDir(repo);
  const locks = LOCKFILES.map((f) => join(dir, f)).filter((f) => existsSync(f));
  if (!locks.length) return;
  const hash = createHash('sha256');
  for (const f of locks) hash.update(readFileSync(f));
  const digest = hash.digest('hex');
  const stamp = join(dir, '.git', 'flujo-install');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === digest) return;
  const res = await bash(repoConfig(repo).install, { cwd: dir, timeoutMs: 20 * 60_000 });
  if (res.code !== 0) throw new Error(`install of ${repo} failed:\n${tail(res.stdout + res.stderr, 3000)}`);
  writeFileSync(stamp, digest);
}

export async function head(repo: string): Promise<string> {
  return (await git(repo, 'rev-parse', 'HEAD')).trim();
}

export async function currentBranch(repo: string): Promise<string> {
  return (await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
}

export async function commitsSince(repo: string, sha: string): Promise<string[]> {
  return lines(await git(repo, 'rev-list', '--reverse', `${sha}..HEAD`));
}

export async function branchCommits(repo: string): Promise<string[]> {
  return lines(await git(repo, 'rev-list', '--reverse', `${baseRef(repo)}..HEAD`));
}

export async function commitSubjects(repo: string): Promise<string> {
  return (await git(repo, 'log', '--reverse', '--format=- %h %s', `${baseRef(repo)}..HEAD`)).trim();
}

export async function mergeBase(repo: string): Promise<string> {
  return (await git(repo, 'merge-base', 'HEAD', baseRef(repo))).trim();
}

// undefined if the file did not exist in that commit.
export async function fileAt(repo: string, sha: string, path: string): Promise<string | undefined> {
  const res = await sh('git', ['show', `${sha}:${path}`], { cwd: repoDir(repo) });
  return res.code === 0 ? res.stdout : undefined;
}

export async function changedFiles(repo: string): Promise<string[]> {
  return lines(await git(repo, 'diff', '--name-only', '--diff-filter=ACMR', `${baseRef(repo)}...HEAD`));
}

// name → "field range": moving a package from devDependencies to dependencies also changes the lock.
function depEntries(text: string | undefined): Map<string, string> {
  const pkg = text === undefined ? {} : (JSON.parse(text) as Record<string, Record<string, string> | undefined>);
  const entries = new Map<string, string>();
  for (const field of DEP_FIELDS) for (const [name, range] of Object.entries(pkg[field] ?? {})) entries.set(name, `${field} ${range}`);
  return entries;
}

// The dependencies the branch changed in some package.json without touching the lock. undefined if there is nothing to update.
export async function depsWithoutLock(repo: string): Promise<{ lock: string; deps: string[] } | undefined> {
  const lock = LOCKFILES.find((f) => existsSync(join(repoDir(repo), f)));
  if (!lock) return undefined;
  const changed = await changedFiles(repo);
  if (changed.includes(lock)) return undefined;
  const base = await mergeBase(repo);
  const deps = new Set<string>();
  for (const path of changed.filter((f) => f === 'package.json' || f.endsWith('/package.json'))) {
    const before = depEntries(await fileAt(repo, base, path));
    const after = depEntries(await fileAt(repo, 'HEAD', path));
    for (const name of new Set([...before.keys(), ...after.keys()])) if (before.get(name) !== after.get(name)) deps.add(name);
  }
  return deps.size ? { lock, deps: [...deps] } : undefined;
}

export async function branchDiff(repo: string): Promise<string> {
  return git(repo, 'diff', `${baseRef(repo)}...HEAD`);
}

export async function statusShort(repo: string): Promise<string> {
  return (await git(repo, 'status', '--short')).trim();
}

export async function commitAll(repo: string, message: string): Promise<void> {
  await git(repo, 'add', '--all');
  await git(repo, 'commit', '--quiet', '-m', message);
}

export async function checkoutDetached(repo: string, sha: string): Promise<void> {
  await git(repo, 'checkout', '--quiet', '--detach', sha);
}

export async function checkoutBranch(repo: string, branch: string): Promise<void> {
  await git(repo, 'checkout', '--quiet', branch);
}

// Squashes the `fixup!` commits into their task commit so there is one commit per logical change.
// false = some fixup did not apply on its task's commit (a later task touched the same lines):
// then the fixups stay where they are as their own `fix:` commits, with the same final tree.
export async function autosquash(repo: string): Promise<boolean> {
  return squashFixups(repoDir(repo), (await git(repo, 'merge-base', 'HEAD', baseRef(repo))).trim());
}

export async function squashFixups(cwd: string, base: string): Promise<boolean> {
  const res = await sh('git', ['rebase', '--quiet', '--interactive', '--autosquash', base], {
    cwd,
    env: { ...process.env, GIT_SEQUENCE_EDITOR: 'true' },
  });
  if (res.code === 0) return true;
  await sh('git', ['rebase', '--abort'], { cwd });
  await keepFixupsInPlace(cwd, base);
  return false;
}

// Replays the commits in the same order (so nothing can conflict) and only rewords the fixups.
// The branch moves only at the end: if anything fails it stays as it was.
async function keepFixupsInPlace(cwd: string, base: string): Promise<void> {
  const run = (...args: string[]) => exec('git', args, { cwd });
  const branch = (await run('rev-parse', '--abbrev-ref', 'HEAD')).trim();
  const shas = lines(await run('rev-list', '--reverse', `${base}..HEAD`));
  await run('checkout', '--quiet', '--detach', base);
  for (const sha of shas) {
    await run('cherry-pick', '--quiet', '--allow-empty', sha);
    const message = (await run('log', '-1', '--format=%B')).trimEnd();
    if (message.startsWith('fixup! ')) await run('commit', '--amend', '--quiet', '--allow-empty', '-m', fixupAsFix(message));
  }
  await run('checkout', '--quiet', '-B', branch);
}

// `fixup! feat(scope): summary` → `fix(scope): review follow-up to summary`, keeping the body.
export function fixupAsFix(message: string): string {
  const [subject = '', ...body] = message.split('\n');
  const target = subject.replace(/^(fixup! )+/, '');
  const conventional = /^\w+(\([^)]*\))?!?: (.+)$/.exec(target);
  const fixed = conventional ? `fix${conventional[1] ?? ''}: review follow-up to ${conventional[2]}` : `fix: review follow-up to ${target}`;
  return [fixed, ...body].join('\n');
}

export async function push(repo: string, branch: string): Promise<void> {
  await git(repo, 'push', '--quiet', '--set-upstream', 'origin', branch);
}

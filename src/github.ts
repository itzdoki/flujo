import { repoConfig, repoDir } from './config.ts';
import { exec, sh } from './sh.ts';

// Always draft and with no reviewers: a person decides when it goes to review.
export async function openDraftPr(repo: string, branch: string, title: string, body: string): Promise<string> {
  const cwd = repoDir(repo);
  const existing = await sh('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url', '--jq', '.[0].url'], { cwd });
  if (existing.code === 0 && existing.stdout.trim()) return existing.stdout.trim();
  const out = await exec(
    'gh',
    ['pr', 'create', '--draft', '--base', repoConfig(repo).base, '--head', branch, '--title', title, '--body-file', '-'],
    { cwd, input: body },
  );
  return out.trim().split('\n').at(-1) ?? out.trim();
}

export type CiCheck = { name: string; bucket: string; link: string };
export type CiResult = { status: 'pass' | 'fail' | 'timeout' | 'none'; failed: CiCheck[] };

const CI_POLL_MS = 30_000;
// Checks can take a moment to appear after the PR is opened.
const CI_APPEAR_MS = 5 * 60_000;

// Waits for the PR's GitHub checks. Run by code with the person's gh, never by the model.
export async function waitForCi(repo: string, url: string, timeoutMs = 30 * 60_000): Promise<CiResult> {
  const started = Date.now();
  for (;;) {
    // gh exits 8 while checks are pending; the JSON is printed anyway.
    const res = await sh('gh', ['pr', 'checks', url, '--json', 'name,bucket,link'], { cwd: repoDir(repo) });
    let checks: CiCheck[] = [];
    try {
      checks = JSON.parse(res.stdout) as CiCheck[];
    } catch {
      // "no checks reported" or a transient error: same as no checks yet.
    }
    const elapsed = Date.now() - started;
    const failed = checks.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel');
    if (failed.length) return { status: 'fail', failed };
    if (checks.length && checks.every((c) => c.bucket !== 'pending')) return { status: 'pass', failed: [] };
    if (!checks.length && elapsed > CI_APPEAR_MS) return { status: 'none', failed: [] };
    if (elapsed > timeoutMs) return { status: 'timeout', failed: [] };
    await new Promise((resolve) => setTimeout(resolve, CI_POLL_MS));
  }
}

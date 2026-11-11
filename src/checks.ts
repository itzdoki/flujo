import { relative } from 'node:path';
import { repoConfig, repoDir } from './config.ts';
import {
  baseRef,
  branchCommits,
  changedFiles,
  checkoutBranch,
  checkoutDetached,
  currentBranch,
  fileAt,
  mergeBase,
} from './git.ts';
import { bash, sh, shellQuote, tail } from './sh.ts';

export type CheckKind = 'typecheck' | 'lint' | 'test' | 'ci';

// Everything a branch must pass before review, QA and release.
export const BRANCH_CHECKS: CheckKind[] = ['typecheck', 'lint', 'test', 'ci'];

export type CheckResult = { ok: boolean; report: string };

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const ESLINT = /^npx eslint\b/;
const MAX_LINES_PER_RULE = 15;

type EslintMessage = { ruleId: string | null; severity: number; line: number; message: string };
type EslintFile = { filePath: string; messages: EslintMessage[] };

// undefined if the output cannot be read: that never counts as a pass.
async function eslintJson(repo: string, args: string[], input?: string): Promise<EslintFile[] | undefined> {
  const res = await sh('npx', ['eslint', '--format', 'json', ...args], {
    cwd: repoDir(repo),
    input,
    timeoutMs: 20 * 60_000,
    env: { ...process.env, CI: 'true' },
  });
  try {
    return JSON.parse(res.stdout) as EslintFile[];
  } catch {
    return undefined;
  }
}

function errorsByRule(messages: EslintMessage[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of messages) if (m.severity === 2) counts.set(m.ruleId ?? 'parse', (counts.get(m.ruleId ?? 'parse') ?? 0) + 1);
  return counts;
}

// Only errors the branch adds count. What was already wrong on the base is left alone: reformatting it pollutes the diff.
async function lintNewErrors(repo: string, files: string[]): Promise<CheckResult> {
  const head = await eslintJson(repo, files);
  if (!head) return { ok: false, report: '### lint: could not read the eslint output' };
  const base = await mergeBase(repo);
  const problems: string[] = [];
  for (const file of head) {
    const errors = file.messages.filter((m) => m.severity === 2);
    if (!errors.length) continue;
    const path = relative(repoDir(repo), file.filePath);
    const before = await fileAt(repo, base, path);
    const baseLint = before === undefined ? [] : await eslintJson(repo, ['--stdin', '--stdin-filename', path], before);
    const baseCounts = errorsByRule(baseLint?.[0]?.messages ?? []);
    for (const [rule, count] of errorsByRule(errors)) {
      const had = baseCounts.get(rule) ?? 0;
      if (count <= had) continue;
      const lines = errors
        .filter((m) => (m.ruleId ?? 'parse') === rule)
        .slice(0, MAX_LINES_PER_RULE)
        .map((m) => `  - ${path}:${m.line} ${m.message}`);
      problems.push(`- ${path}: \`${rule}\` went from ${had} to ${count} error(s). The new ones are among these lines:\n${lines.join('\n')}`);
    }
  }
  if (!problems.length) return { ok: true, report: '' };
  return {
    ok: false,
    report: `### lint: new errors from the branch\n\nFix only these, on the lines the branch touched. The ones already on the base stay as they are.\n\n${problems.join('\n')}`,
  };
}

export async function repoChecks(repo: string, kinds: CheckKind[]): Promise<CheckResult> {
  const cfg = repoConfig(repo);
  const files = (await changedFiles(repo)).filter((f) => CODE_FILE.test(f));
  const failures: string[] = [];
  for (const kind of kinds) {
    if (kind === 'ci') {
      for (const cmd of (cfg.ci ?? []).map((c) => c.replaceAll('{base}', baseRef(repo)))) {
        const res = await bash(cmd, { cwd: repoDir(repo), timeoutMs: 20 * 60_000, env: { ...process.env, CI: 'true' } });
        if (res.code !== 0) {
          failures.push(`### ci: \`${cmd}\` (exit ${res.code})\n\n\`\`\`\n${tail(`${res.stdout}\n${res.stderr}`.trim())}\n\`\`\``);
        }
      }
      continue;
    }
    const template = cfg[kind];
    if (!template) continue;
    if (template.includes('{files}') && !files.length) continue;
    if (kind === 'lint' && ESLINT.test(template)) {
      const res = await lintNewErrors(repo, files);
      if (!res.ok) failures.push(res.report);
      continue;
    }
    const cmd = template.replace('{files}', files.map(shellQuote).join(' '));
    const res = await bash(cmd, { cwd: repoDir(repo), timeoutMs: 20 * 60_000, env: { ...process.env, CI: 'true' } });
    if (res.code !== 0) {
      failures.push(`### ${kind}: \`${cmd}\` (exit ${res.code})\n\n\`\`\`\n${tail(`${res.stdout}\n${res.stderr}`.trim())}\n\`\`\``);
    }
  }
  return { ok: failures.length === 0, report: failures.join('\n\n') };
}

export function checksMarkdown(repo: string): string {
  const cfg = repoConfig(repo);
  const kinds = ['typecheck', 'lint', 'test'] as const;
  const rows: string[] = kinds
    .filter((k) => cfg[k])
    .map((k) => {
      const cmd = `- ${k}: \`${cfg[k]!.replace('{files}', '<files the branch touched>')}\``;
      return k === 'lint' && ESLINT.test(cfg[k]!) ? `${cmd} (only errors the branch adds count)` : cmd;
    });
  for (const cmd of cfg.ci ?? []) rows.push(`- ci: \`${cmd}\``);
  return rows.length ? rows.join('\n') : '- (this repo has no checks configured)';
}

// Team rule: every commit compiles on its own. Checked after squashing the fixups.
export async function verifyEachCommit(repo: string): Promise<CheckResult> {
  if (!repoConfig(repo).typecheck) return { ok: true, report: '' };
  const branch = await currentBranch(repo);
  const shas = await branchCommits(repo);
  try {
    // The last commit is the whole branch, which already passed all checks.
    for (const sha of shas.slice(0, -1)) {
      await checkoutDetached(repo, sha);
      const res = await repoChecks(repo, ['typecheck']);
      if (!res.ok) return { ok: false, report: `Commit ${sha.slice(0, 8)} does not compile on its own.\n\n${res.report}` };
    }
  } finally {
    await checkoutBranch(repo, branch);
  }
  return { ok: true, report: '' };
}

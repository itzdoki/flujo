import type { CiCheck } from './github.ts';

export const FLUJO_MARK = '<!-- flujo:review -->';
export const CI_HOLD_MARK = '<!-- flujo:ci-hold -->';
export const CI_STALE_MS = 3 * 60 * 60_000;
// Right after a push GitHub may not list the checks yet, so "no checks" on a fresh head is not green.
export const CI_REGISTER_MS = 10 * 60_000;

export type GhUser = { login: string; type: string };
export type GhReview = { user: GhUser; state: string; body: string; commit_id: string; submitted_at: string };
export type GhComment = { user: GhUser; body: string; created_at: string; path?: string; line?: number | null };
export type PrSnapshot = {
  repo: string; number: number; url: string; title: string; body: string; author: string;
  base: string; head: string; headCommittedAt: string; mergeable: string; isDraft: boolean;
  commits: string[]; reviews: GhReview[]; comments: GhComment[]; checks: CiCheck[];
};
export type ReviewReason = 'never' | 'new-commits' | 'new-replies' | 'ci-green';
export type CiGate = 'ok' | 'wait' | 'hold';
export type Verdict = 'approve' | 'request_changes' | 'comment';
export type InlineComment = { path: string; line: number; body: string };
export type PrVerdict = { repo: string; number: number; verdict: Verdict; body: string; comments: InlineComment[] };

const time = (iso: string) => Date.parse(iso);

export function lastOwnerReview(pr: PrSnapshot, owner: string): GhReview | undefined {
  return pr.reviews
    .filter((r) => r.user.login === owner && r.state !== 'PENDING')
    .reduce<GhReview | undefined>((a, r) => (!a || time(r.submitted_at) > time(a.submitted_at) ? r : a), undefined);
}

export function needsReview(pr: PrSnapshot, owner: string): ReviewReason | undefined {
  const last = lastOwnerReview(pr, owner);
  if (!last) return 'never';
  if (last.commit_id !== pr.head) return 'new-commits';
  const since = Math.max(
    time(last.submitted_at),
    ...pr.comments.filter((c) => c.user.login === owner).map((c) => time(c.created_at)),
  );
  const human = (u: GhUser) => u.login !== owner && u.type !== 'Bot';
  const replied =
    pr.comments.some((c) => human(c.user) && time(c.created_at) > since) ||
    pr.reviews.some((r) => human(r.user) && r.body !== '' && time(r.submitted_at) > since);
  if (replied) return 'new-replies';
  const done = pr.checks.length > 0 && pr.checks.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
  if (last.body.includes(CI_HOLD_MARK) && done) return 'ci-green';
  return undefined;
}

export function ciGate(checks: CiCheck[], headCommittedAt: string, now: Date): CiGate {
  if (checks.some((c) => c.bucket === 'fail' || c.bucket === 'cancel')) return 'hold';
  const age = now.getTime() - time(headCommittedAt);
  // An unreadable commit date can't prove the checks had time to register.
  if (Number.isNaN(age)) return 'hold';
  if (checks.some((c) => c.bucket === 'pending')) return age < CI_STALE_MS ? 'wait' : 'hold';
  if (!checks.length && age < CI_REGISTER_MS) return 'wait';
  return 'ok';
}

export function finalEvent(verdict: Verdict, gate: CiGate): { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; held: boolean } {
  if (verdict === 'request_changes') return { event: 'REQUEST_CHANGES', held: false };
  if (gate === 'hold') return { event: 'COMMENT', held: true };
  return { event: verdict === 'approve' ? 'APPROVE' : 'COMMENT', held: false };
}

export function ticketId(title: string): string | undefined {
  return title.match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0];
}

export function batches<T>(items: T[], key: (t: T) => string, size: (t: T) => number, max: number): T[][] {
  const groups = new Map<string, T[]>();
  for (const it of items) groups.set(key(it), [...(groups.get(key(it)) ?? []), it]);
  const out: T[][] = [];
  let total = 0;
  for (const g of groups.values()) {
    const n = g.reduce((s, t) => s + size(t), 0);
    if (out.length && total + n <= max) {
      out[out.length - 1].push(...g);
      total += n;
    } else {
      out.push([...g]);
      total = n;
    }
  }
  return out;
}

export function matchVerdicts(pending: PrSnapshot[], got: PrVerdict[]): { matched: [PrSnapshot, PrVerdict][]; missing: PrSnapshot[] } {
  const matched: [PrSnapshot, PrVerdict][] = [];
  const missing: PrSnapshot[] = [];
  for (const pr of pending) {
    const v = got.find((g) => g.repo === pr.repo && g.number === pr.number);
    if (v) matched.push([pr, v]);
    else missing.push(pr);
  }
  return { matched, missing };
}

export function foldComments(body: string, comments: InlineComment[]): string {
  if (!comments.length) return body;
  return `${body}\n\n${comments.map((c) => `- \`${c.path}:${c.line}\` ${c.body}`).join('\n')}`;
}

import { agent, AgentError, READ_TOOLS } from './claude.ts';
import { reviewConfig } from './config.ts';
import { notify } from './notify.ts';
import { prompt } from './prompts.ts';
import {
  batches, CI_HOLD_MARK, ciGate, finalEvent, FLUJO_MARK, lastOwnerReview, matchVerdicts, needsReview, ticketId,
  type CiGate, type PrSnapshot, type PrVerdict, type ReviewReason,
} from './reviewDecide.ts';
import { ghLogin, postReview, prChecks, prHead, searchOpenPrs, snapshot } from './reviewGh.ts';
import { cleanWorktrees, prepareWorktree, writeDiffs } from './reviewGit.ts';
import { prReviewSchema } from './schemas.ts';
import { Run } from './run.ts';

const MAX_BATCH_BYTES = 300_000;
const DEFAULT_FOOTER = '_Automatic review by flujo: nobody is watching live._';

type Prepared = { worktree: string; diff: string; since?: string; sinceSha?: string; bytes: number };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const pad = (n: number) => String(n).padStart(2, '0');
const key = (pr: PrSnapshot) => `${pr.repo}#${pr.number}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const indent = (text: string) => (text.trim() ? text.trim().split('\n').map((l) => `    ${l}`).join('\n') : '    (no text)');

export function renderPrBlock(pr: PrSnapshot, owner: string, gate: CiGate, files: Prepared): string {
  const last = lastOwnerReview(pr, owner);
  const since = Math.max(
    last ? Date.parse(last.submitted_at) : -Infinity,
    ...pr.comments.filter((c) => c.user.login === owner).map((c) => Date.parse(c.created_at)),
  );
  const entries = [
    ...pr.reviews
      // Same as needsReview: a review without text from someone else (a bare approval) is not a reply.
      .filter((r) => r.state !== 'PENDING' && (r.user.login === owner || r.body !== ''))
      .map((r) => ({ at: r.submitted_at, user: r.user, kind: `review ${r.state}`, body: r.body })),
    ...pr.comments.map((c) => ({ at: c.created_at, user: c.user, kind: c.path ? `inline ${c.path}:${c.line ?? '?'}` : 'comment', body: c.body })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Same rule as needsReview: only people other than the owner make something new, bots don't.
  const conversation = entries.map((e) => {
    const isNew = e.user.login !== owner && e.user.type !== 'Bot' && Date.parse(e.at) > since;
    return `- ${isNew ? '[new] ' : ''}${e.at} ${e.user.login} (${e.kind}):\n${indent(e.body)}`;
  });
  const checks = pr.checks.length ? pr.checks.map((c) => `  - ${c.name}: ${c.bucket}`).join('\n') : '  - none reported';
  return [
    `### ${key(pr)}: ${pr.title}`,
    '',
    `- Author: ${pr.author}`,
    `- Base: ${pr.base}`,
    `- Worktree: \`${files.worktree}\``,
    `- Diff: \`${files.diff}\``,
    ...(files.since ? [`- Since-diff from the last reviewed commit ${files.sinceSha}: \`${files.since}\``] : []),
    `- CI gate: ${gate}`,
    `- Checks:\n${checks}`,
    `- Mergeable: ${pr.mergeable}`,
    `- Commits:\n${pr.commits.map((c) => `  - ${c}`).join('\n')}`,
    '',
    '#### Description',
    '',
    pr.body.trim() || '(empty)',
    '',
    '#### Conversation',
    '',
    conversation.join('\n') || '(none)',
  ].join('\n');
}

// Per batch: a model only sees its own batch, so an entry it returns for a PR of another batch must not count.
export function matchBatches(results: { batch: PrSnapshot[]; reviews: PrVerdict[] }[]): ReturnType<typeof matchVerdicts> {
  const out: ReturnType<typeof matchVerdicts> = { matched: [], missing: [] };
  for (const r of results) {
    const { matched, missing } = matchVerdicts(r.batch, r.reviews);
    out.matched.push(...matched);
    out.missing.push(...missing);
  }
  return out;
}

export async function reviewPoll(opts: { dry?: boolean; now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const cfg = reviewConfig();
  let owner: string;
  const all: PrSnapshot[] = [];
  try {
    owner = await ghLogin();
    for (const author of cfg.authors.filter((a) => !same(a, owner))) {
      for (const p of await searchOpenPrs(cfg.org, author)) {
        const pr = await snapshot(cfg.org, p.repo, p.number);
        // The search index lags: the fresh data decides drafts, and the owner never reviews their own PR.
        if (!pr.isDraft && !same(pr.author, owner)) all.push(pr);
      }
    }
  } catch (err) {
    await notify('flujo review-poll failed', message(err).slice(0, 300), 'critical');
    throw err;
  }

  const gates = new Map(all.map((pr) => [pr, ciGate(pr.checks, pr.headCommittedAt, now)]));
  const reasons = new Map<PrSnapshot, ReviewReason>();
  for (const pr of all) {
    const reason = needsReview(pr, owner);
    if (!reason) continue;
    // GitHub allows one pending review per user and PR, so posting would fail until the owner submits or deletes it.
    if (pr.reviews.some((r) => r.state === 'PENDING' && same(r.user.login, owner))) {
      console.log(`${key(pr)} has an unsubmitted review of yours, skipped`);
      continue;
    }
    // A pending check never reaches the model: finalEvent would approve with CI still running.
    if (gates.get(pr) === 'wait') console.log(`${key(pr)} waits for CI (${reason})`);
    else reasons.set(pr, reason);
  }
  const pending = [...reasons.keys()];
  if (!pending.length) {
    console.log('nothing to review');
    return;
  }
  const tickets = new Set(pending.map((pr) => ticketId(pr.title)).filter((t) => t !== undefined));
  const siblings = all.filter((pr) => !reasons.has(pr) && tickets.has(ticketId(pr.title) ?? ''));

  const run = Run.open(`review-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}`);
  run.set({ status: 'running', phase: 'review', reason: undefined });
  try {
    run.log(`pending: ${pending.map((pr) => `${key(pr)} (${reasons.get(pr)})`).join(', ')}`);
    await cleanWorktrees();
    const prepared = new Map<PrSnapshot, Prepared>();
    for (const pr of [...pending, ...siblings]) {
      const worktree = await prepareWorktree(cfg.org, pr);
      const last = lastOwnerReview(pr, owner);
      const sinceSha = last && last.commit_id !== pr.head ? last.commit_id : undefined;
      const diffs = await writeDiffs(pr, sinceSha, run.path('diffs'));
      prepared.set(pr, { worktree, ...diffs, ...(diffs.since ? { sinceSha } : {}) });
    }

    const results: { batch: PrSnapshot[]; reviews: PrVerdict[] }[] = [];
    const groups = batches(pending, (pr) => ticketId(pr.title) ?? key(pr), (pr) => prepared.get(pr)!.bytes, MAX_BATCH_BYTES);
    for (const [i, batch] of groups.entries()) {
      const label = `pr-review-${i + 1}`;
      const batchTickets = new Set(batch.map((pr) => ticketId(pr.title)));
      const related = siblings.filter((pr) => batchTickets.has(ticketId(pr.title)));
      const out = await agent<{ reviews: PrVerdict[] }>({
        run,
        step: 'prReview',
        label,
        cwd: run.dir,
        tools: READ_TOOLS,
        addDirs: [...batch, ...related].map((pr) => prepared.get(pr)!.worktree),
        schema: prReviewSchema(batch),
        prompt: prompt('prReview', {
          prs: batch.map((pr) => renderPrBlock(pr, owner, gates.get(pr)!, prepared.get(pr)!)).join('\n\n'),
          siblings: related.length
            ? related.map((pr) => `- ${key(pr)}: ${pr.title}, diff \`${prepared.get(pr)!.diff}\``).join('\n')
            : 'none',
        }),
      });
      run.writeJson(`${label}.json`, out);
      results.push({ batch, reviews: out.reviews });
    }

    const { matched, missing } = matchBatches(results);
    for (const pr of missing) run.log(`${key(pr)}: no verdict from the model, retries next hour`);
    const posted: string[] = [];
    const failed: string[] = [];
    for (const [pr, verdict] of matched) {
      // One PR failing must not drop the verdicts already paid for on the others.
      try {
        if ((await prHead(cfg.org, pr.repo, pr.number)) !== pr.head) {
          run.log(`${key(pr)}: head moved during the review, retries next hour`);
          continue;
        }
        // The model call can last long enough for CI to change, so the gate is decided again right before posting.
        const gate = ciGate(await prChecks(cfg.org, pr.repo, pr.number), pr.headCommittedAt, new Date());
        if (gate === 'wait') {
          run.log(`${key(pr)}: CI is running again, retries next hour`);
          continue;
        }
        const { event, held } = finalEvent(verdict.verdict, gate);
        const body = `${verdict.body}\n\n${cfg.footer ?? DEFAULT_FOOTER}\n${FLUJO_MARK}${held ? `\n${CI_HOLD_MARK}` : ''}`;
        const line = `${key(pr)} ${event} (${reasons.get(pr)})`;
        if (opts.dry) {
          console.log(JSON.stringify({ repo: pr.repo, number: pr.number, event, body, comments: verdict.comments }, null, 2));
          run.log(`dry: ${line}`);
          continue;
        }
        const how = await postReview(cfg.org, pr.repo, pr.number, { commit_id: pr.head, event, body, comments: verdict.comments });
        run.log(`${line}${how === 'folded' ? ', inline comments folded into the body' : ''}`);
        run.state.prs[key(pr)] = `${event} ${pr.url}`;
        posted.push(line);
      } catch (err) {
        run.log(`✗ ${key(pr)}: ${message(err)}`);
        failed.push(key(pr));
      }
    }
    if (posted.length) await notify(`flujo reviewed ${posted.length} PRs`, posted.join('\n'));
    if (failed.length) throw new Error(`could not review ${failed.join(', ')}`);
    run.set({ status: 'done' });
  } catch (err) {
    const reason = message(err);
    run.set({ status: 'failed', reason });
    run.log(`✗ ${reason}`);
    const limit = err instanceof AgentError && err.limit;
    await notify('flujo review-poll failed', `${limit ? 'usage limit, retries next hour\n' : ''}${reason}`.slice(0, 300), 'critical');
    throw err;
  }
}

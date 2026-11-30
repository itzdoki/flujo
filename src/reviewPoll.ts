import { agent, AgentError, READ_TOOLS } from './claude.ts';
import { reviewConfig } from './config.ts';
import { notify, NotifiedError } from './notify.ts';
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

export async function reviewPoll(opts: { dry?: boolean; now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const cfg = reviewConfig();
  // Sends the run's only failure notification; cli sees NotifiedError and does not send a second one.
  const fail = async (reason: string, limit = false): Promise<never> => {
    await notify('flujo review-poll failed', `${limit ? 'usage limit, retries next hour\n' : ''}${reason}`.slice(0, 300), 'critical');
    throw new NotifiedError(reason);
  };
  const failed: string[] = [];
  let owner = '';
  const all: PrSnapshot[] = [];
  try {
    owner = await ghLogin();
    for (const author of cfg.authors.filter((a) => !same(a, owner))) {
      for (const p of await searchOpenPrs(cfg.org, author)) {
        // One PR that can't be read must not block the others every hour.
        try {
          const pr = await snapshot(cfg.org, p.repo, p.number);
          // The search index lags: the fresh data decides drafts, and the owner never reviews their own PR.
          if (!pr.isDraft && !same(pr.author, owner)) all.push(pr);
        } catch (err) {
          console.log(`✗ ${p.repo}#${p.number}: ${message(err)}`);
          failed.push(`${p.repo}#${p.number}`);
        }
      }
    }
  } catch (err) {
    await fail(message(err));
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
    if (failed.length) await fail(`could not read ${failed.join(', ')}`);
    return;
  }
  const tickets = new Set(pending.map((pr) => ticketId(pr.title)).filter((t) => t !== undefined));
  const siblings = all.filter((pr) => !reasons.has(pr) && tickets.has(ticketId(pr.title) ?? ''));

  const run = Run.open(`review-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}`);
  run.set({ status: 'running', phase: 'review', reason: undefined });
  let limit = false;
  try {
    run.log(`pending: ${pending.map((pr) => `${key(pr)} (${reasons.get(pr)})`).join(', ')}`);
    if (failed.length) run.log(`✗ could not read ${failed.join(', ')}`);
    await cleanWorktrees();
    const prepared = new Map<PrSnapshot, Prepared>();
    for (const pr of [...pending, ...siblings]) {
      // A repo that can't be cloned or diffed must not block the other PRs.
      try {
        const worktree = await prepareWorktree(cfg.org, pr);
        const last = lastOwnerReview(pr, owner);
        const sinceSha = last && last.commit_id !== pr.head ? last.commit_id : undefined;
        const diffs = await writeDiffs(pr, sinceSha, run.path('diffs'));
        prepared.set(pr, { worktree, ...diffs, ...(diffs.since ? { sinceSha } : {}) });
      } catch (err) {
        run.log(`✗ ${key(pr)}: ${message(err)}`);
        failed.push(key(pr));
      }
    }
    const ready = pending.filter((pr) => prepared.has(pr));
    const context = siblings.filter((pr) => prepared.has(pr));

    const posted: string[] = [];
    // One PR failing must not drop the verdicts already paid for on the others.
    const post = async (pr: PrSnapshot, verdict: PrVerdict) => {
      try {
        if ((await prHead(cfg.org, pr.repo, pr.number)) !== pr.head) {
          run.log(`${key(pr)}: head moved during the review, retries next hour`);
          return;
        }
        // The model was told the snapshot's gate; if CI changed meanwhile its verdict may rest on the wrong gate
        // (a comment saying approval waits for CI would never be retried), so the next hour reviews it again.
        const gate = ciGate(await prChecks(cfg.org, pr.repo, pr.number), pr.headCommittedAt, new Date());
        if (gate !== gates.get(pr)) {
          run.log(`${key(pr)}: CI gate went from ${gates.get(pr)} to ${gate} during the review, retries next hour`);
          return;
        }
        const { event, held } = finalEvent(verdict.verdict, gate);
        const body = `${verdict.body}\n\n${cfg.footer ?? DEFAULT_FOOTER}\n${FLUJO_MARK}${held ? `\n${CI_HOLD_MARK}` : ''}`;
        const line = `${key(pr)} ${event} (${reasons.get(pr)})`;
        if (opts.dry) {
          console.log(JSON.stringify({ repo: pr.repo, number: pr.number, event, body, comments: verdict.comments }, null, 2));
          run.log(`dry: ${line}`);
          return;
        }
        const how = await postReview(cfg.org, pr.repo, pr.number, { commit_id: pr.head, event, body, comments: verdict.comments });
        run.log(`${line}${how === 'folded' ? ', inline comments folded into the body' : ''}`);
        run.state.prs[key(pr)] = `${event} ${pr.url}`;
        posted.push(line);
      } catch (err) {
        run.log(`✗ ${key(pr)}: ${message(err)}`);
        failed.push(key(pr));
      }
    };

    const groups = batches(ready, (pr) => ticketId(pr.title) ?? key(pr), (pr) => prepared.get(pr)!.bytes, MAX_BATCH_BYTES);
    for (const [i, batch] of groups.entries()) {
      const label = `pr-review-${i + 1}`;
      try {
        const batchTickets = new Set(batch.map((pr) => ticketId(pr.title)));
        const related = context.filter((pr) => batchTickets.has(ticketId(pr.title)));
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
        // A model only sees its own batch, so an entry it returns for a PR of another batch must not count.
        const { matched, missing } = matchVerdicts(batch, out.reviews);
        for (const pr of missing) run.log(`${key(pr)}: no verdict from the model, retries next hour`);
        // Posted right away: a later batch failing or the run being killed must not throw away verdicts already paid for.
        for (const [pr, verdict] of matched) await post(pr, verdict);
      } catch (err) {
        run.log(`✗ ${label}: ${message(err)}`);
        if (err instanceof AgentError && err.limit) limit = true;
        failed.push(...batch.map(key));
      }
    }

    if (posted.length) await notify(`flujo reviewed ${posted.length} PRs`, posted.join('\n'));
    if (failed.length) throw new Error(`could not review ${failed.join(', ')}`);
    run.set({ status: 'done' });
  } catch (err) {
    const reason = message(err);
    run.set({ status: 'failed', reason });
    run.log(`✗ ${reason}`);
    await fail(reason, limit || (err instanceof AgentError && err.limit));
  }
}

import { readFileSync, rmSync } from 'node:fs';
import { runAcceptance, commandProblem, type AcceptanceResult } from './acceptance.ts';
import { agent, AgentError, READ_TOOLS, WRITE_TOOLS } from './claude.ts';
import { BRANCH_CHECKS, checksMarkdown, repoChecks, verifyEachCommit, type CheckResult } from './checks.ts';
import { config, repoConfig, repoDir, REPOS_DIR } from './config.ts';
import * as git from './git.ts';
import { openDraftPr, waitForCi } from './github.ts';
import { comment, getIssue, issueMarkdown, markInReview, markStarted, queuedIssues, type Issue } from './linear.ts';
import { notify } from './notify.ts';
import { prompt } from './prompts.ts';
import { Run, type TaskEntry } from './run.ts';
import {
  enrichSchema,
  FIX,
  IMPLEMENT,
  planSchema,
  QA_NOTES,
  RELEASE,
  reviewSchema,
  type Enrich,
  type Finding,
  type Fix,
  type Implement,
  type Plan,
  type QaNotes,
  type Release,
  type Review,
} from './schemas.ts';
import { bash, tail } from './sh.ts';

export const PHASES = ['enrich', 'plan', 'implement', 'check', 'review', 'qa', 'release', 'qaNotes'] as const;
export type Phase = (typeof PHASES)[number];

const PR_FOOTER = '\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)';

// `resume`: the timer is resuming it and the saved --until applies. Without `resume`, this run's --until replaces the saved one.
type RunOpts = { until?: Phase; issueFile?: string; resume?: boolean };

type Ctx = { run: Run; issue: Issue; spec: string; branch: string; until?: Phase };

// `planned`: the run reached the phase asked with --until; nothing needs fixing.
class StopHere extends Error {
  readonly planned: boolean;
  constructor(message: string, planned = false) {
    super(message);
    this.planned = planned;
  }
}

const unique = <T>(items: T[]) => [...new Set(items)];

export async function poll(): Promise<void> {
  for (const queued of await queuedIssues(config().linearLabel)) {
    const state = Run.peek(queued.identifier);
    // A `running` run with no owner is one that was cut off (we already hold the lock). `failed` and `stopped` wait for a person.
    const pending =
      !state ||
      state.status === 'paused' ||
      state.status === 'running' ||
      (state.status === 'blocked' && queued.updatedAt > state.updatedAt);
    if (!pending) continue;
    await runIssue(queued.identifier, { resume: true });
    return;
  }
  console.log('nothing pending in the inbox');
}

export async function runIssue(id: string, opts: RunOpts = {}): Promise<void> {
  const run = Run.open(id, Boolean(opts.issueFile));
  if (run.state.status === 'done') {
    run.log('this run already finished; use --fresh to repeat it');
    return;
  }
  // If it was blocked on questions, it is researched again with the new answers.
  if (run.state.status === 'blocked') for (const f of ['enrich.json', 'spec.md']) rmSync(run.path(f), { force: true });
  if (!opts.resume) run.state.until = opts.until;
  if (!opts.resume && run.state.sizeHold) Object.assign(run.state, { sizeHold: false, bigPlanOk: true });
  run.set({ status: 'running', reason: undefined });
  try {
    await pipeline(run, { ...opts, until: run.state.until as Phase | undefined });
  } catch (err) {
    if (err instanceof StopHere) {
      run.set({ status: 'stopped', reason: err.message });
      run.log(`■ ${err.message}`);
      // The size brake already notified with its own message.
      if (err.planned) await notify(`${id}: reached ${run.state.phase}`, err.message, 'low');
      else if (!run.state.sizeHold) await notify(`${id}: stopped`, err.message);
      return;
    }
    const limit = err instanceof AgentError && err.limit;
    const reason = err instanceof Error ? err.message : String(err);
    run.set({ status: limit ? 'paused' : 'failed', reason });
    run.log(`✗ ${reason}`);
    if (limit) await notify(`${id}: paused by usage limit`, `resumes by itself on the next timer cycle\n${reason.slice(0, 200)}`);
    else await notify(`${id}: failed in ${run.state.phase}`, reason.slice(0, 300), 'critical');
  }
}

async function pipeline(run: Run, opts: RunOpts): Promise<void> {
  const issue = await loadIssue(run, opts.issueFile);
  const from = run.state.phase === 'start' ? '' : `\nresuming at ${run.state.phase}`;
  await notify(`${issue.identifier}: started`, `${issue.title}${from}`, 'low');
  const enrich = await enrichPhase(run, issue);
  if (!enrich) return;
  const ctx: Ctx = {
    run,
    issue,
    // spec.md rules: it can be fixed by hand between one --until and the next run.
    spec: run.read('spec.md') ?? enrich.spec_markdown,
    branch: run.state.branch ?? (issue.branchName || `${issue.identifier.toLowerCase()}-flujo`),
    until: opts.until,
  };
  leave(ctx, 'enrich');

  await estimateBrake(ctx, enrich);
  const plan = await planPhase(ctx, enrich.repos);
  await sizeBrake(ctx, plan);
  const repos = unique(plan.tasks.map((t) => t.repo));
  await branchesPhase(ctx, repos);
  await implementPhase(ctx, plan);
  await checkPhase(ctx, repos);
  const openFindings = await reviewPhase(ctx, plan, repos);
  const results = await qaPhase(ctx, plan);
  await releasePhase(ctx, results, openFindings, repos);
  await qaNotesPhase(ctx, results, repos);

  const prs = Object.values(run.state.prs);
  if (prs.length) {
    const moved = await markInReview(issue);
    if (moved) run.log(`issue moved to ${moved}`);
  }
  const ciFailed = await watchCi(ctx);
  run.set({ status: 'done', phase: 'done' });
  run.log(`✓ done${prs.length ? `: ${prs.join(' ')}` : ' (local mode, nothing published)'}`);
  if (!ciFailed) await notify(`${issue.identifier} done`, prs.length ? prs.join('\n') : 'local mode: nothing published');
}

// The PR is already published: a red CI is reported, not fixed. Returns true if some PR failed.
async function watchCi(ctx: Ctx): Promise<boolean> {
  let anyFailed = false;
  for (const [repo, url] of Object.entries(ctx.run.state.prs)) {
    ctx.run.log(`waiting for CI on ${url}`);
    const ci = await waitForCi(repo, url);
    const id = ctx.issue.identifier;
    if (ci.status === 'pass') ctx.run.log(`  CI passed: ${repo}`);
    else if (ci.status === 'none') ctx.run.log(`  no CI checks reported for ${repo}`);
    else if (ci.status === 'timeout') {
      ctx.run.log(`  CI still running for ${repo}; stopped waiting`);
      await notify(`${id}: CI still running`, `${url}\nflujo stopped waiting; check it on GitHub`, 'low');
    } else {
      anyFailed = true;
      const lines = ci.failed.map((c) => `- ${c.name}: ${c.link}`).join('\n');
      ctx.run.log(`  ✗ CI failed on ${repo}:\n${lines}`);
      await notify(`${id}: CI failed`, `${url}\n${lines}`.slice(0, 300), 'critical');
    }
  }
  return anyFailed;
}

function enter(ctx: Ctx, phase: string): void {
  ctx.run.set({ phase });
  ctx.run.log(`== ${phase}`);
}

function leave(ctx: Ctx, phase: Phase): void {
  if (ctx.until === phase) {
    throw new StopHere(`reached ${phase} as asked (--until); run \`node src/cli.ts run ${ctx.issue.identifier}\` to continue`, true);
  }
}

async function loadIssue(run: Run, issueFile?: string): Promise<Issue> {
  // A local run resumed without --issue-file reuses the issue it saved; it never goes to Linear.
  const saved = run.state.local && !issueFile ? run.readJson<Issue>('issue.json') : undefined;
  const issue =
    saved ?? (issueFile ? (JSON.parse(readFileSync(issueFile, 'utf8')) as Issue) : await getIssue(run.state.issue));
  run.writeJson('issue.json', issue);
  if (!run.state.local && !issue.assignee?.isMe) throw new Error('the issue is not assigned to you; flujo only takes yours');
  if (!run.state.local) {
    const moved = await markStarted(issue);
    if (moved) run.log(`issue moved to ${moved}`);
  }
  return issue;
}

// ── enrich ──────────────────────────────────────────────────────────────

async function enrichPhase(run: Run, issue: Issue): Promise<Enrich | undefined> {
  run.set({ phase: 'enrich' });
  run.log('== enrich');
  let enrich = run.readJson<Enrich>('enrich.json');
  if (!enrich) {
    const all = Object.keys(config().repos);
    for (const repo of all) {
      await git.syncRepo(repo);
      await git.checkoutBase(repo);
    }
    enrich = await agent<Enrich>({
      run,
      step: 'enrich',
      label: 'enrich',
      cwd: REPOS_DIR,
      tools: READ_TOOLS,
      schema: enrichSchema(all),
      prompt: prompt('enrich', { issue: issueMarkdown(issue), reposDir: REPOS_DIR, repos: repoList(all) }),
    });
    if (enrich.assumptions.length) {
      enrich.spec_markdown = `${enrich.spec_markdown.trim()}\n\n## Assumptions\n\n${enrich.assumptions.map((a) => `- ${a}`).join('\n')}\n`;
    }
    run.writeJson('enrich.json', enrich);
    run.write('spec.md', enrich.spec_markdown);
  }
  if (enrich.blocking_questions.length) {
    await block(run, issue, enrich.blocking_questions, enrich.blocking_intro ?? '');
    return undefined;
  }
  return enrich;
}

// The opening is written by enrich, in the team's language; the English one is only a fallback.
async function block(run: Run, issue: Issue, questions: string[], intro: string): Promise<void> {
  const opening = intro.trim() || '**flujo** needs an answer before continuing. Once you answer on this issue, it resumes on the next cycle.';
  const body = [opening, '', ...questions.map((q, i) => `${i + 1}. ${q}`)].join('\n');
  if (run.state.local) run.write('blocked.md', body);
  else await comment(issue.id, body);
  run.set({ status: 'blocked', reason: questions.join(' / ') });
  run.log(`⏸ blocked with ${questions.length} question(s)`);
  await notify(`${issue.identifier}: has questions`, questions.join('\n').slice(0, 300));
}

// ── plan ────────────────────────────────────────────────────────────────

async function planPhase(ctx: Ctx, repos: string[]): Promise<Plan> {
  enter(ctx, 'plan');
  let plan = ctx.run.readJson<Plan>('plan.json');
  if (!plan) {
    for (const repo of repos) {
      await git.syncRepo(repo);
      await git.checkoutBase(repo);
    }
    let retry = '';
    for (let attempt = 1; ; attempt++) {
      plan = await agent<Plan>({
        run: ctx.run,
        step: 'plan',
        label: `plan-${attempt}`,
        cwd: REPOS_DIR,
        tools: READ_TOOLS,
        schema: planSchema(repos),
        prompt: prompt('plan', {
          issue: issueMarkdown(ctx.issue),
          spec: ctx.spec,
          reposDir: REPOS_DIR,
          repos: repoList(repos),
          allow: config().acceptanceAllow.map((c) => `\`${c}\``).join(', '),
          checks: repos.map((r) => `**${r}**\n\n${checksMarkdown(r)}`).join('\n\n'),
          retry,
        }),
      });
      const problems = planProblems(plan, repos);
      if (!problems.length) break;
      if (attempt === 2) throw new Error(`the plan still has problems: ${problems.join('; ')}`);
      ctx.run.log(`  the plan has problems, second attempt: ${problems.join('; ')}`);
      retry = `## Fix this from the previous attempt\n\n${problems.map((p) => `- ${p}`).join('\n')}`;
    }
    ctx.run.writeJson('plan.json', plan);
    ctx.run.set({
      tasks: Object.fromEntries(
        plan.tasks.map((t) => [t.id, { repo: t.repo, title: t.title, status: 'pending' as const, shas: [] }]),
      ),
    });
  }
  leave(ctx, 'plan');
  return plan;
}

// Tests do not count toward the file limit: if they did, they would stop exactly the well-tested issues.
const TEST_FILE = /(^|\/)__tests__\/|\.(spec|test)\.[cm]?[jt]sx?$/;
const isTestFile = (path: string) => TEST_FILE.test(path);

// The same brake, but using the enrich estimate: it stops before paying for the plan, which is the most expensive step.
async function estimateBrake(ctx: Ctx, enrich: Enrich): Promise<void> {
  const { maxTasks, maxFiles } = config().planLimits;
  const est = enrich.estimate;
  if (!est || ctx.run.state.bigPlanOk || ctx.run.read('plan.json') || (est.tasks <= maxTasks && est.files <= maxFiles)) return;
  const id = ctx.issue.identifier;
  const msg = `big issue according to enrich (~${est.tasks} tasks, ~${est.files} files not counting tests): review spec.md and run \`node src/cli.ts run ${id}\` to continue`;
  ctx.run.set({ sizeHold: true });
  await notify(`${id}: big issue, stopped before the plan`, msg);
  throw new StopHere(msg);
}

// A "small" issue can turn out big (7 tasks, 35 files): before spending on implementing, a person should look at it.
async function sizeBrake(ctx: Ctx, plan: Plan): Promise<void> {
  const { maxTasks, maxFiles } = config().planLimits;
  const files = unique(plan.tasks.flatMap((t) => t.files)).filter((f) => !isTestFile(f)).length;
  if (ctx.run.state.bigPlanOk || (plan.tasks.length <= maxTasks && files <= maxFiles)) return;
  const id = ctx.issue.identifier;
  const msg = `big plan (${plan.tasks.length} tasks, ${files} files not counting tests): review spec.md and plan.json and run \`node src/cli.ts run ${id}\` to continue`;
  ctx.run.set({ sizeHold: true });
  await notify(`${id}: big plan, stopped before implementing`, msg);
  throw new StopHere(msg);
}

function planProblems(plan: Plan, repos: string[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const task of plan.tasks) {
    if (ids.has(task.id)) problems.push(`duplicate task id: ${task.id}`);
    ids.add(task.id);
    if (!repos.includes(task.repo)) problems.push(`${task.id} uses a repo outside the spec: ${task.repo}`);
  }
  for (const item of plan.acceptance) {
    const problem = commandProblem(item.command, config().acceptanceAllow);
    if (problem) problems.push(`${item.id}: ${problem}`);
  }
  if (!plan.acceptance.length) problems.push('there are no executable acceptance criteria');
  return problems;
}

// ── branches and implementation ─────────────────────────────────────────────

async function branchesPhase(ctx: Ctx, repos: string[]): Promise<void> {
  enter(ctx, 'branches');
  ctx.run.set({ repos, branch: ctx.branch });
  for (const repo of repos) {
    await git.syncRepo(repo);
    if (!ctx.run.state.pushed.includes(repo) && (await git.remoteBranchExists(repo, ctx.branch))) {
      throw new Error(`${repo}: branch ${ctx.branch} already exists on GitHub; flujo does not work on branches it did not create`);
    }
    await git.prepareBranch(repo, ctx.branch);
    await git.installDeps(repo);
  }
}

async function implementPhase(ctx: Ctx, plan: Plan): Promise<void> {
  enter(ctx, 'implement');
  for (const task of plan.tasks) {
    const entry = ctx.run.state.tasks[task.id];
    if (entry.status === 'done') continue;
    // With a commit but no typecheck: a brake or a crash cut it off. It is not implemented again; it resumes from the typecheck.
    if (!entry.shas.length) await implementTask(ctx, plan, task, entry);
    // Before the typecheck: without the package installed, the fix would waste rounds working around it.
    await lockBrake(ctx, task.repo);
    await ensureGreen(ctx, task.repo, `the typecheck fails after ${task.id}`, () => repoChecks(task.repo, ['typecheck']));
    entry.status = 'done';
    ctx.run.save();
  }
  leave(ctx, 'implement');
}

async function implementTask(ctx: Ctx, plan: Plan, task: Plan['tasks'][number], entry: TaskEntry): Promise<void> {
  await git.resetWorkTree(task.repo);
  const before = await git.head(task.repo);
  const out = await agent<Implement>({
    run: ctx.run,
    step: 'implement',
    label: `implement-${task.id}`,
    cwd: repoDir(task.repo),
    // Without this, reading another cloned repo (e.g. one used as a reference) falls outside the folder and is denied.
    addDirs: [REPOS_DIR],
    tools: WRITE_TOOLS,
    schema: IMPLEMENT,
    prompt: prompt('implement', {
      taskId: task.id,
      repo: task.repo,
      branch: ctx.branch,
      base: repoConfig(task.repo).base,
      repoNotes: repoNotes(task.repo),
      taskTitle: task.title,
      taskInstructions: task.instructions,
      taskFiles: task.files.map((f) => `\`${f}\``).join(', ') || '(not specified)',
      commitMessage: task.commit_message,
      spec: ctx.spec,
      planOutline: planOutline(plan),
      ledger: ledger(ctx),
      checks: checksMarkdown(task.repo),
    }),
  });
  const shas = await git.commitsSince(task.repo, before);
  const dirty = await git.statusShort(task.repo);
  if (!shas.length) throw new Error(`${task.id}: the implementer left no commit. ${out.notes}`);
  if (dirty) throw new Error(`${task.id}: uncommitted changes left:\n${dirty}`);
  if (shas.length > 1) ctx.run.log(`  ${task.id} left ${shas.length} commits instead of one`);
  Object.assign(entry, { shas, notes: out.notes, deviations: out.deviations });
  ctx.run.save();
}

async function checkPhase(ctx: Ctx, repos: string[]): Promise<void> {
  enter(ctx, 'check');
  for (const repo of repos) {
    await lockBrake(ctx, repo);
    await regenerate(ctx, repo);
    await ensureGreen(ctx, repo, 'the branch checks fail', () => repoChecks(repo, BRANCH_CHECKS));
  }
  leave(ctx, 'check');
}

// flujo does not install packages: if the branch changes dependencies, a person updates the lock.
async function lockBrake(ctx: Ctx, repo: string): Promise<void> {
  const gap = await git.depsWithoutLock(repo);
  if (!gap) return;
  const update = gap.lock === 'pnpm-lock.yaml' ? 'pnpm install --lockfile-only' : 'npm install --package-lock-only';
  throw new StopHere(
    `${repo}: the branch changes dependencies (${gap.deps.join(', ')}) and does not update \`${gap.lock}\`. ` +
      `In \`${repoDir(repo)}\`, branch \`${ctx.branch}\`: run \`${update}\`, commit the lock with ` +
      `\`git commit --fixup=<commit that touched package.json>\` and run \`node src/cli.ts run ${ctx.issue.identifier}\` to continue`,
  );
}

// Generated files are produced by flujo, not the model: that way it does not need permission to run the repo's scripts.
async function regenerate(ctx: Ctx, repo: string): Promise<void> {
  for (const gen of repoConfig(repo).generate ?? []) {
    const res = await bash(gen.cmd, { cwd: repoDir(repo), timeoutMs: 10 * 60_000 });
    if (res.code !== 0) throw new Error(`${repo}: \`${gen.cmd}\` failed:\n${tail(res.stdout + res.stderr, 1500)}`);
    if (!(await git.statusShort(repo))) continue;
    await git.commitAll(repo, gen.commit);
    ctx.run.log(`  ${repo}: regenerated with \`${gen.cmd}\``);
  }
}

// The one who verifies does not fix: each failure goes back to a fix agent and is verified again, with a cap on rounds.
async function ensureGreen(ctx: Ctx, repo: string, reason: string, check: () => Promise<CheckResult>): Promise<void> {
  let res = await check();
  for (let round = 1; !res.ok; round++) {
    if (round > config().maxFixRounds) {
      throw new Error(`${repo}: ${reason}, and it still fails after ${round - 1} fix round(s).\n${tail(res.report, 1500)}`);
    }
    await fixAgent(ctx, repo, reason, res.report);
    res = await check();
  }
}

async function fixAgent(ctx: Ctx, repo: string, reason: string, report: string): Promise<void> {
  const before = await git.head(repo);
  const out = await agent<Fix>({
    run: ctx.run,
    step: 'fix',
    label: `fix-${ctx.run.state.phase}-${repo}`,
    cwd: repoDir(repo),
    addDirs: [REPOS_DIR],
    tools: WRITE_TOOLS,
    schema: FIX,
    prompt: prompt('fix', {
      repo,
      branch: ctx.branch,
      repoNotes: repoNotes(repo),
      reason,
      report,
      ledger: ledger(ctx, repo),
      spec: ctx.spec,
      checks: checksMarkdown(repo),
    }),
  });
  const dirty = await git.statusShort(repo);
  if (dirty) throw new Error(`${repo}: the fix left uncommitted changes:\n${dirty}`);
  // A fix that added a package and could not install it did not fail: it is waiting for the lock.
  await lockBrake(ctx, repo);
  if (!out.fixed) throw new Error(`${repo}: the fix could not handle "${reason}": ${out.notes}`);
  const made = await git.commitsSince(repo, before);
  ctx.run.log(`  fix: ${made.length} commit(s). ${out.notes.slice(0, 200)}`);
}

// ── review and acceptance ──────────────────────────────────────────────

async function reviewPhase(ctx: Ctx, plan: Plan, repos: string[]): Promise<Finding[]> {
  enter(ctx, 'review');
  const saved = ctx.run.readJson<Finding[]>('open-findings.json');
  if (saved) {
    leave(ctx, 'review');
    return saved;
  }
  let open: Finding[] = [];
  let previous = '';
  for (let round = 1; round <= config().reviewRounds; round++) {
    const diffFiles: string[] = [];
    for (const repo of repos) {
      const name = `diff-${repo}.patch`;
      ctx.run.write(name, await git.branchDiff(repo));
      diffFiles.push(`- ${repo}: \`${ctx.run.path(name)}\``);
    }
    const review = await agent<Review>({
      run: ctx.run,
      // The first round looks for problems; the later ones verify fixes and a cheaper model is enough.
      step: round === 1 ? 'review' : 'reviewRecheck',
      label: `review-${round}`,
      cwd: REPOS_DIR,
      addDirs: [ctx.run.dir],
      tools: READ_TOOLS,
      schema: reviewSchema(repos, plan.tasks.map((t) => t.id)),
      prompt: prompt('review', {
        branch: ctx.branch,
        reposDir: REPOS_DIR,
        diffFiles: diffFiles.join('\n'),
        commits: await commitsMarkdown(repos),
        checks: repos.map((r) => `**${r}**\n\n${checksMarkdown(r)}`).join('\n\n'),
        spec: ctx.spec,
        planOutline: planOutline(plan),
        previous,
      }),
    });
    ctx.run.writeJson(`review-${round}.json`, review);
    const blocking = review.findings.filter((f) => f.severity !== 'minor');
    if (!blocking.length) {
      open = [];
      break;
    }
    for (const repo of unique(blocking.map((f) => f.repo))) {
      const report = blocking.filter((f) => f.repo === repo).map(findingLine).join('\n');
      await fixAgent(ctx, repo, 'the code review found problems', report);
      await ensureGreen(ctx, repo, 'the checks fail after fixing the review', () =>
        repoChecks(repo, BRANCH_CHECKS),
      );
    }
    // If there is no round left, this appears in the PR as "fixed without re-review".
    open = blocking;
    previous = `## What you flagged in the previous round (it already went through a fix)\n\n${blocking.map(findingLine).join('\n')}\n\nVerify that it is resolved and look for new problems.`;
  }
  ctx.run.writeJson('open-findings.json', open);
  leave(ctx, 'review');
  return open;
}

async function qaPhase(ctx: Ctx, plan: Plan): Promise<AcceptanceResult[]> {
  enter(ctx, 'qa');
  let results = await runAcceptance(plan.acceptance);
  for (let round = 1; results.some((r) => r.exit !== 0); round++) {
    const failing = results.filter((r) => r.exit !== 0);
    if (round > config().maxFixRounds) {
      ctx.run.writeJson('acceptance.json', results);
      throw new Error(`acceptance criteria that fail: ${failing.map((f) => f.id).join(', ')}`);
    }
    for (const repo of unique(failing.map((f) => f.repo))) {
      const report = failing
        .filter((f) => f.repo === repo)
        .map((f) => `### ${f.id}: ${f.criterion}\n\n\`${f.command}\` → exit ${f.exit}\n\n\`\`\`\n${f.output}\n\`\`\``)
        .join('\n\n');
      await fixAgent(ctx, repo, 'acceptance criteria that fail', report);
      await ensureGreen(ctx, repo, 'the checks fail after fixing the acceptance', () =>
        repoChecks(repo, BRANCH_CHECKS),
      );
    }
    results = await runAcceptance(plan.acceptance);
  }
  ctx.run.writeJson('acceptance.json', results);
  leave(ctx, 'qa');
  return results;
}

// ── release ─────────────────────────────────────────────────────────

async function releasePhase(ctx: Ctx, results: AcceptanceResult[], openFindings: Finding[], repos: string[]): Promise<void> {
  enter(ctx, 'release');
  for (const repo of repos) {
    if (ctx.run.state.prs[repo]) continue;
    if (!ctx.run.state.pushed.includes(repo)) {
      // The review fixes may have left what was generated in check out of date.
      await regenerate(ctx, repo);
      if (!(await git.autosquash(repo))) ctx.run.log(`  ${repo}: a fixup did not apply on its task's commit, so the fixups stay as their own fix: commits`);
      const each = await verifyEachCommit(repo);
      if (!each.ok) throw new Error(`${repo}: ${tail(each.report, 1500)}`);
    }
    const deviations = Object.entries(ctx.run.state.tasks)
      .filter(([, t]) => t.repo === repo)
      .flatMap(([id, t]) => (t.deviations ?? []).map((d) => `- ${id}: ${d}`));
    const findings = openFindings.filter((f) => f.repo === repo);
    // The already-squashed diff: the description comes from what remains, not from notes written before the fixes.
    const diffName = `diff-${repo}-final.patch`;
    ctx.run.write(diffName, await git.branchDiff(repo));
    const rel = await agent<Release>({
      run: ctx.run,
      step: 'release',
      label: `release-${repo}`,
      cwd: repoDir(repo),
      addDirs: [ctx.run.dir],
      tools: READ_TOOLS,
      schema: RELEASE,
      prompt: prompt('release', {
        repo,
        diffFile: ctx.run.path(diffName),
        checksPassed: checksMarkdown(repo),
        issueId: ctx.issue.identifier,
        issueTitle: ctx.issue.title,
        spec: ctx.spec,
        commits: await git.commitSubjects(repo),
        deviations: deviations.join('\n') || '(none)',
        acceptance: acceptanceMarkdown(results.filter((r) => r.repo === repo)),
        openFindings: findings.length
          ? `Fixed in the last round without re-review:\n${findings.map(findingLine).join('\n')}`
          : '(none)',
      }),
    });
    const title = rel.title.includes(ctx.issue.identifier) ? rel.title : `${rel.title} (${ctx.issue.identifier})`;
    const body = `${rel.body.trim()}${PR_FOOTER}`;
    ctx.run.write(`pr-${repo}.md`, `# ${title}\n\n${body}\n`);
    if (ctx.run.state.local) {
      ctx.run.log(`  local mode: the PR for ${repo} was left in pr-${repo}.md, not published`);
      continue;
    }
    if (!ctx.run.state.pushed.includes(repo)) {
      await git.push(repo, ctx.branch);
      ctx.run.set({ pushed: [...ctx.run.state.pushed, repo] });
    }
    const url = await openDraftPr(repo, ctx.branch, title, body);
    ctx.run.set({ prs: { ...ctx.run.state.prs, [repo]: url } });
    ctx.run.log(`  draft PR: ${url}`);
  }
  leave(ctx, 'release');
}

async function qaNotesPhase(ctx: Ctx, results: AcceptanceResult[], repos: string[]): Promise<void> {
  enter(ctx, 'qaNotes');
  if (!ctx.run.state.qaPosted) {
    const prs = repos.map((r) => `- ${r}: ${ctx.run.state.prs[r] ?? '(not published)'}`).join('\n');
    const qa = await agent<QaNotes>({
      run: ctx.run,
      step: 'qaNotes',
      label: 'qa-notes',
      cwd: REPOS_DIR,
      tools: READ_TOOLS,
      schema: QA_NOTES,
      prompt: prompt('qaNotes', {
        issueId: ctx.issue.identifier,
        spec: ctx.spec,
        prs,
        commits: await commitsMarkdown(repos),
        acceptance: acceptanceMarkdown(results),
      }),
    });
    // qa-notes opens with the PR list in the team's language; if a link is missing, it goes on top so none is lost.
    const urls = Object.values(ctx.run.state.prs);
    const body = urls.every((u) => qa.markdown.includes(u)) ? qa.markdown.trim() : `${prs}\n\n${qa.markdown.trim()}`;
    ctx.run.write('qa-notes.md', body);
    if (ctx.run.state.local) ctx.run.log('  local mode: the script was left in qa-notes.md, not published');
    else await comment(ctx.issue.id, body);
    ctx.run.set({ qaPosted: true });
  }
  leave(ctx, 'qaNotes');
}

// ── material for the prompts ──────────────────────────────────────────

function repoList(repos: string[]): string {
  return repos
    .map((r) => {
      const cfg = repoConfig(r);
      return `- \`${r}\` (base \`${cfg.base}\`)${cfg.notes ? `: ${cfg.notes}` : ''}`;
    })
    .join('\n');
}

function repoNotes(repo: string): string {
  const { notes, generate } = repoConfig(repo);
  const lines = notes ? [`Repo notes: ${notes}`] : [];
  // Without this, a test that warns "generated file out of date" leads the agent to run the generator, which is denied.
  if (generate?.length) {
    const cmds = generate.map((g) => `\`${g.cmd}\``).join(', ');
    lines.push(`Generated files are regenerated by flujo after implementing (${cmds}): do not run it or hand-edit what it produces. If a test fails only because that is out of date, ignore it.`);
  }
  return lines.join('\n\n');
}

function planOutline(plan: Plan): string {
  return plan.tasks.map((t) => `- ${t.id} (${t.repo}): ${t.title}`).join('\n');
}

// The task ledger: what each agent built and in which commit, so the next one does not overwrite or repeat it.
function ledger(ctx: Ctx, repo?: string): string {
  const rows = Object.entries(ctx.run.state.tasks)
    .filter(([, t]) => !repo || t.repo === repo)
    .map(([id, t]) => {
      if (!t.shas.length) return `- ${id} (${t.repo}) ${t.title}: pending`;
      const extra = [t.notes, ...(t.deviations ?? []).map((d) => `deviation: ${d}`)].filter(Boolean).join(' · ');
      return `- ${id} (${t.repo}) ${t.title}: commit ${t.shas.map((s) => s.slice(0, 10)).join(', ')}${extra ? `. ${extra}` : ''}`;
    });
  return rows.join('\n') || '(nothing yet)';
}

async function commitsMarkdown(repos: string[]): Promise<string> {
  const parts: string[] = [];
  for (const repo of repos) parts.push(`**${repo}**\n\n${(await git.commitSubjects(repo)) || '(no commits)'}`);
  return parts.join('\n\n');
}

function acceptanceMarkdown(results: AcceptanceResult[]): string {
  if (!results.length) return '(none in this repo)';
  return results
    .map((r) => `- ${r.exit === 0 ? '✅' : '❌'} ${r.id} ${r.criterion}: \`${r.command}\` (exit ${r.exit})`)
    .join('\n');
}

function findingLine(f: Finding): string {
  return `- [${f.severity}] ${f.repo}/${f.file}:${f.line} (${f.task_id}): ${f.problem} → ${f.suggestion}`;
}

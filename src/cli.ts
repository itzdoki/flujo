import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENV_FILE } from './config.ts';
import { withLock } from './lock.ts';
import { PHASES, poll, runIssue, type Phase } from './pipeline.ts';
import { notify, NotifiedError } from './notify.ts';
import { addLesson } from './prompts.ts';
import { reviewPoll } from './reviewPoll.ts';
import { Run, runId } from './run.ts';
import { watch } from './watch.ts';

if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const USAGE = `usage:
  flujo run <ISSUE> [--until <phase>] [--fresh] [--issue-file <issue.json>]
  flujo poll
  flujo review-poll [--dry]
  flujo status [ISSUE]
  flujo watch <ISSUE> [--once]
  flujo lesson <step> "<lesson>"

phases: ${PHASES.join(', ')}
steps: enrich, plan, implement, fix, review, release, qaNotes, prReview`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function status(id?: string): void {
  if (id) {
    const state = Run.peek(id);
    if (!state) {
      console.log(`no run for ${id}`);
      return;
    }
    console.log(JSON.stringify(state, null, 2));
    const log = join(Run.dirFor(id), 'run.log');
    if (existsSync(log)) console.log(`\n${readFileSync(log, 'utf8').trim().split('\n').slice(-25).join('\n')}`);
    return;
  }
  const runs = Run.all();
  if (!runs.length) console.log('no runs yet');
  for (const s of runs) {
    const detail = s.reason ?? Object.values(s.prs).join(' ');
    console.log(
      [
        s.issue.padEnd(9),
        s.status.padEnd(8),
        s.phase.padEnd(9),
        `US$${s.costUsd.toFixed(2)}`.padStart(9),
        s.updatedAt.slice(0, 16).replace('T', ' '),
        detail.split('\n')[0].slice(0, 90),
      ].join('  '),
    );
  }
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'run': {
      const id = args[0]?.toUpperCase();
      if (!id || id.startsWith('--')) throw new Error(USAGE);
      const until = flag(args, '--until');
      if (until && !PHASES.includes(until as Phase)) throw new Error(`unknown phase: ${until}\n\n${USAGE}`);
      await withLock(async () => {
        if (args.includes('--fresh')) Run.archive(id);
        await runIssue(id, { until: until as Phase | undefined, issueFile: flag(args, '--issue-file') });
      });
      break;
    }
    case 'poll':
      await withLock(poll);
      break;
    case 'review-poll':
      await withLock(() => reviewPoll({ dry: args.includes('--dry') }), 'review-lock');
      break;
    case 'status':
      status(runId(args[0]));
      break;
    case 'watch': {
      const id = runId(args[0]);
      if (!id || id.startsWith('--')) throw new Error(USAGE);
      await watch(id, { once: args.includes('--once') });
      break;
    }
    case 'lesson': {
      const [step, ...text] = args;
      if (!step || !text.length) throw new Error(USAGE);
      addLesson(step, text.join(' '));
      console.log(`lesson added to lessons/${step}.md`);
      break;
    }
    default:
      console.log(USAGE);
      if (cmd) process.exitCode = 1;
  }
}

main().catch(async (err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(msg);
  process.exitCode = 1;
  // Usage errors show in the terminal; a crash during an unattended run sends a notification.
  if (err instanceof NotifiedError) return;
  if (msg !== USAGE && !msg.endsWith(USAGE)) await notify('flujo crashed', msg.slice(0, 300), 'critical');
});

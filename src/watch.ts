import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Run, type RunState } from './run.ts';

// One table row: a phase, an agent call or a loose note from the log.
export type LogEntry =
  | { kind: 'phase'; at: Date; phase: string }
  | { kind: 'step'; at: Date; label: string; model: string; secs?: number; turns?: string; costUsd?: number }
  | { kind: 'note'; at: Date; text: string };

// Formats written by claude.ts ("→ label (model/effort)" and "← label Ns, N turns, US$x") and pipeline.ts ("== phase").
// END_RE also accepts "turnos": older run.log files were written in Spanish.
const LINE_RE = /^(\S+) (.*)$/;
const PHASE_RE = /^== (\S+)/;
const START_RE = /^→ (\S+) \(([^)]+)\)/;
const END_RE = /^← (\S+) (\d+)s, (\S+) (?:turns|turnos), US\$([\d.]+)/;

export function parseRunLog(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const at = new Date(m[1]);
    if (Number.isNaN(at.getTime())) continue;
    const msg = m[2];
    const phase = PHASE_RE.exec(msg);
    const start = START_RE.exec(msg);
    const end = END_RE.exec(msg);
    if (phase) entries.push({ kind: 'phase', at, phase: phase[1] });
    else if (start) entries.push({ kind: 'step', at, label: start[1], model: start[2] });
    else if (end) {
      // Closes the last open call with that label; if there is none (truncated log), creates it.
      const open = entries.findLast((e) => e.kind === 'step' && e.label === end[1] && e.secs === undefined);
      const done = { secs: Number(end[2]), turns: end[3], costUsd: Number(end[4]) };
      if (open?.kind === 'step') Object.assign(open, done);
      else entries.push({ kind: 'step', at, label: end[1], model: '?', ...done });
    } else entries.push({ kind: 'note', at, text: msg.trim() });
  }
  return entries;
}

const hhmm = (d: Date): string =>
  d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

const duration = (secs: number): string =>
  secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s`;

export function renderRun(state: RunState, entries: LogEntry[], now: Date = new Date()): string {
  const out: string[] = [];
  const prs = Object.values(state.prs);
  out.push(
    `${state.issue}  ${state.status}  phase ${state.phase}  US$${state.costUsd.toFixed(2)}  ` +
      `${state.agentCalls} calls  since ${hhmm(new Date(state.startedAt))}`,
  );
  if (state.reason) out.push(`reason: ${state.reason.split('\n')[0]}`);
  if (prs.length) out.push(`PRs: ${prs.join(' ')}`);
  out.push('');
  out.push(['Time ', 'Step'.padEnd(22), 'Model'.padEnd(15), 'Duration'.padStart(10), 'Turns'.padStart(7), 'Cost'.padStart(9)].join('  '));

  for (const [i, e] of entries.entries()) {
    // Consecutive phases with no steps between them (what was already done on resume) go on one line.
    if (e.kind === 'phase' && entries[i - 1]?.kind === 'phase') out[out.length - 1] += ` → ${e.phase}`;
    else if (e.kind === 'phase') out.push(`${hhmm(e.at)}  == ${e.phase}`);
    else if (e.kind === 'note') out.push(`${hhmm(e.at)}     ${e.text}`);
    else {
      // Only the last unfinished call of a live run is "running"; the others were cut off.
      const running = e.secs === undefined && state.status === 'running' && e === entries.findLast((x) => x.kind === 'step');
      const secs = e.secs ?? Math.round((now.getTime() - e.at.getTime()) / 1000);
      out.push(
        [
          hhmm(e.at),
          e.label.padEnd(22),
          e.model.padEnd(15),
          (e.secs !== undefined ? duration(secs) : running ? `running ${duration(secs)}` : 'cut off').padStart(10),
          (e.turns ?? '').padStart(7),
          (e.costUsd !== undefined ? `US$${e.costUsd.toFixed(2)}` : '').padStart(9),
        ].join('  ').trimEnd(),
      );
    }
  }
  return out.join('\n');
}

function snapshot(id: string): string | undefined {
  const state = Run.peek(id);
  if (!state) return undefined;
  const log = join(Run.dirFor(id), 'run.log');
  return renderRun(state, existsSync(log) ? parseRunLog(readFileSync(log, 'utf8')) : []);
}

// Shows the run as a table and refreshes it until it stops running (or once with --once).
export async function watch(id: string, opts: { once?: boolean; intervalMs?: number } = {}): Promise<void> {
  for (;;) {
    const text = snapshot(id);
    if (!text) {
      console.log(`no run for ${id}`);
      return;
    }
    const live = Run.peek(id)?.status === 'running';
    if (!opts.once && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
    console.log(text);
    if (opts.once || !live) return;
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 5000));
  }
}

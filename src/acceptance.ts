import { repoDir } from './config.ts';
import type { Acceptance } from './schemas.ts';
import { sh, tail } from './sh.ts';

export type AcceptanceResult = Acceptance & { exit: number; output: string };

// The commands are written by the plan agent: they run without a shell and only if they start with an allowed prefix.
// Inside quotes there is nothing to interpret: a `-t "a|b"` reaches jest as the regex `a|b`.
const SHELL_CHARS = /[;&|`$<>\\]/;
const LINE_BREAK = /[\n\r]/;
// Inside double quotes `\"` and `\\` are escapes, as in a shell; single quotes have none.
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

export function splitCommand(cmd: string): string[] | undefined {
  const argv: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let started = false;
  const chars = [...cmd.trim()];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && (chars[i + 1] === '"' || chars[i + 1] === '\\')) cur += chars[++i];
      else if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) argv.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) argv.push(cur);
  return argv;
}

export function commandProblem(cmd: string, allow: string[]): string | undefined {
  if (LINE_BREAK.test(cmd) || SHELL_CHARS.test(cmd.replace(QUOTED, ''))) return `\`${cmd}\` uses shell characters`;
  const argv = splitCommand(cmd);
  if (!argv?.length) return `\`${cmd}\` has unclosed quotes or is empty`;
  const ok = allow.some((prefix) => prefix.split(' ').every((word, i) => argv[i] === word));
  return ok ? undefined : `\`${cmd}\` does not start with an allowed command`;
}

const TEST_RUNNERS = [['npx', 'jest'], ['npx', 'vitest'], ['npm', 'test'], ['npm', 'run', 'test'], ['pnpm', 'test'], ['node', '--test']];

const ANSI = /\x1b\[[0-9;]*m/g;

// jest: "Tests:       3 passed, 3 total" · vitest: "      Tests  3 passed (3)" · node --test: "ℹ pass 3" or "# pass 3".
function passedCount(text: string): number | undefined {
  const summary = text.match(/^\s*Tests:?\s+(.+)$/m);
  if (summary) return Number(summary[1].match(/(\d+) passed/)?.[1] ?? 0);
  const node = text.match(/^(?:#|ℹ)\s*pass\s+(\d+)/m);
  return node ? Number(node[1]) : undefined;
}

// Exit 0 from a test runner is not enough: with a -t that matches nothing, jest skips everything and exits 0.
export function silentPass(argv: string[], output: string): string | undefined {
  if (!TEST_RUNNERS.some((prefix) => prefix.every((word, i) => argv[i] === word))) return undefined;
  const text = output.replace(ANSI, '');
  const passed = passedCount(text);
  if (passed === undefined) return 'could not read how many tests ran';
  if (passed === 0) return 'no tests ran';
  const filtered = argv.some((a) => a === '-t' || a.startsWith('--testNamePattern'));
  const skipped = text.match(/^\s*Test (?:Suites|Files):?.*?(\d+) skipped/m);
  if (filtered && skipped && Number(skipped[1]) > 0) return `${skipped[1]} file(s) have no test with that name`;
  return undefined;
}

export async function runAcceptance(items: Acceptance[]): Promise<AcceptanceResult[]> {
  const results: AcceptanceResult[] = [];
  for (const item of items) {
    const [bin, ...args] = splitCommand(item.command) ?? [];
    const res = await sh(bin, args, {
      cwd: repoDir(item.repo),
      timeoutMs: 10 * 60_000,
      env: { ...process.env, CI: 'true' },
    });
    const output = `${res.stdout}\n${res.stderr}`.trim();
    const silent = res.code === 0 ? silentPass([bin, ...args], output) : undefined;
    results.push({
      ...item,
      exit: silent ? 1 : res.code,
      output: tail(silent ? `${output}\n\n[flujo] counts as a failure: ${silent}` : output, 4000),
    });
  }
  return results;
}

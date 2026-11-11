import { spawn } from 'node:child_process';

export type ShResult = { code: number; stdout: string; stderr: string };

type ShOpts = { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv };

// No shell: arguments reach the process as they are.
export function sh(cmd: string, args: string[], opts: ShOpts = {}): Promise<ShResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs) : undefined;
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      // 124 is the timeout(1) convention for "killed for taking too long".
      resolve({ code: code ?? (signal ? 124 : 1), stdout, stderr });
    });
    // If the process exits before reading stdin, writing to it raises EPIPE: without this handler it takes down the whole orchestrator.
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
}

export async function exec(cmd: string, args: string[], opts: ShOpts = {}): Promise<string> {
  const res = await sh(cmd, args, opts);
  if (res.code !== 0) throw new Error(`${cmd} ${args.join(' ')} → exit ${res.code}\n${tail(res.stderr || res.stdout, 2000)}`);
  return res.stdout;
}

// Only for commands from config/flujo.json, which we write ourselves. Anything an agent proposes goes through sh().
export function bash(script: string, opts: ShOpts = {}): Promise<ShResult> {
  return sh('bash', ['-c', script], opts);
}

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export function tail(text: string, max = 6000): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

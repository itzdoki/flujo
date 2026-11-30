import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// One run at a time: protects the subscription limits and the shared clones.
export async function withLock(fn: () => Promise<void>, name = 'lock'): Promise<boolean> {
  const LOCK = join(DATA_DIR, name);
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, 'utf8'));
    if (pid && alive(pid)) {
      console.log(`flujo is already running (pid ${pid})`);
      return false;
    }
    rmSync(LOCK, { force: true });
  }
  try {
    writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
  } catch (err) {
    // Another run took the lock between the check above and this write.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    console.log('flujo is already running');
    return false;
  }
  try {
    await fn();
  } finally {
    rmSync(LOCK, { force: true });
  }
  return true;
}

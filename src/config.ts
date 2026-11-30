import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR =
  process.env.FLUJO_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'flujo');
export const REPOS_DIR = join(DATA_DIR, 'repos');
export const RUNS_DIR = join(DATA_DIR, 'runs');
export const ENV_FILE = join(homedir(), '.config', 'flujo', 'env');
// Each user's repos live outside the flujo repo: see config/repos.example.json.
export const REPOS_FILE = join(homedir(), '.config', 'flujo', 'repos.json');
export const REVIEW_REPOS_DIR = join(DATA_DIR, 'review-repos');
export const REVIEW_FILE = join(homedir(), '.config', 'flujo', 'review.json');
export const CONVENTIONS_FILE = join(homedir(), '.config', 'flujo', 'conventions.md');

export type RepoConfig = {
  url: string;
  base: string;
  install: string;
  // {files} is replaced by the code files the branch touched; with no files, the command does not run.
  typecheck?: string;
  lint?: string;
  test?: string;
  notes?: string;
  // Checks that otherwise only CI runs (a ratchet, a lint rule of the pipeline): flujo runs them with the
  // other branch checks. Run with bash; {base} becomes the base branch ref (e.g. origin/develop).
  ci?: string[];
  // Files the repo generates from code: flujo runs these, not the model, and commits whatever changes.
  generate?: { cmd: string; commit: string }[];
};

// `reviewRecheck` uses the `review` prompt: only the model changes for the round that verifies the fixes.
export type StepName = 'enrich' | 'plan' | 'implement' | 'fix' | 'review' | 'reviewRecheck' | 'release' | 'qaNotes' | 'prReview';

export type StepConfig = { model: string; effort: string; timeoutMin: number };

export type Config = {
  linearLabel: string;
  maxFixRounds: number;
  reviewRounds: number;
  // A plan bigger than this stops before implementing until a person reviews it. Tests do not count as files.
  planLimits: { maxTasks: number; maxFiles: number };
  acceptanceAllow: string[];
  steps: Record<StepName, StepConfig>;
  repos: Record<string, RepoConfig>;
};

let cached: Config | undefined;

export function config(): Config {
  if (!cached) {
    const base = JSON.parse(readFileSync(join(ROOT, 'config', 'flujo.json'), 'utf8')) as Omit<Config, 'repos'>;
    const repos = existsSync(REPOS_FILE) ? (JSON.parse(readFileSync(REPOS_FILE, 'utf8')) as Config['repos']) : {};
    cached = { ...base, repos };
  }
  return cached;
}

export type ReviewConfig = { org: string; authors: string[]; footer?: string };

export function reviewConfig(): ReviewConfig {
  if (!existsSync(REVIEW_FILE)) throw new Error(`review-poll needs ${REVIEW_FILE}`);
  const c = JSON.parse(readFileSync(REVIEW_FILE, 'utf8')) as ReviewConfig;
  if (!c.org || !c.authors?.length) throw new Error(`review-poll needs ${REVIEW_FILE}`);
  return c;
}

export function repoConfig(name: string): RepoConfig {
  const repo = config().repos[name];
  if (!repo) throw new Error(`unknown repo: ${name} (repos go in ${REPOS_FILE})`);
  return repo;
}

export function repoDir(name: string): string {
  return join(REPOS_DIR, name);
}

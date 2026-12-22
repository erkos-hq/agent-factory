// Shared helpers. Zero dependencies on purpose: the factory must run in any repo.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class FactoryError extends Error {}
export const fail = (message) => { throw new FactoryError(message); };

export function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}
export function tryGit(cwd, ...args) {
  try { return git(cwd, ...args); } catch { return null; }
}

/** Real path of `target`, even when its last segments do not exist yet. */
export function realTarget(target) {
  let base = path.resolve(target);
  const rest = [];
  while (!existsSync(base)) {
    rest.unshift(path.basename(base));
    base = path.dirname(base);
  }
  return path.join(realpathSync(base), ...rest);
}

/** Root of the git worktree that holds `target` (file or folder, existing or not). */
export function repoRoot(target) {
  let dir = path.resolve(target);
  while (!existsSync(dir)) dir = path.dirname(dir);
  return tryGit(dir, 'rev-parse', '--show-toplevel') ?? tryGit(path.dirname(dir), 'rev-parse', '--show-toplevel');
}

export function loadConfig(root) {
  const file = path.join(root, 'factory', 'config.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

const globCache = new Map();
function globToRegExp(glob) {
  if (!globCache.has(glob)) {
    const source = glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/|\*\*|\*|\?/g, (t) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[t]);
    // The globs come from factory/config.json.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    globCache.set(glob, new RegExp(`^${source}$`));
  }
  return globCache.get(glob);
}
export const matches = (file, globs) => globs.some((g) => globToRegExp(g).test(file));

/** Expand "@source"-style references from config.paths. */
export function roleScope(config, role) {
  const entry = config.roles[role] ?? config.roles.conductor;
  return entry.write.flatMap((g) => (g.startsWith('@') ? config.paths[g.slice(1)] : [g]));
}

export function cardFromBranch(branch) {
  const m = /^(?:worktree-)?card[-/](\d+)(?:\D|$)/.exec(branch ?? '');
  return m ? Number(m[1]) : null;
}
export const currentBranch = (root) => tryGit(root, 'branch', '--show-current') || null;
export const currentCard = (root) => cardFromBranch(currentBranch(root));
export const pad = (card) => String(card).padStart(4, '0');
export const head = (root) => git(root, 'rev-parse', 'HEAD');

const splitZ = (text) => (text ? text.split('\0').filter(Boolean) : []);
export const filesBetween = (root, from, to = 'HEAD') =>
  splitZ(tryGit(root, 'diff', '--name-only', '--no-renames', '-z', from, to) ?? '');
export const dirtyFiles = (root) =>
  splitZ(git(root, 'status', '--porcelain', '--no-renames', '-z', '-uall')).map((l) => l.slice(3));

export function mergeBase(root, config) {
  for (const ref of [`origin/${config.baseBranch}`, config.baseBranch]) {
    const sha = tryGit(root, 'merge-base', ref, 'HEAD');
    if (sha) return sha;
  }
  return fail(`Cannot find a merge base with ${config.baseBranch}. Fetch it first.`);
}

/** Put file names in a command. Whoever writes a branch chooses its file names, so the shell must not read them as code. */
export const withFiles = (command, files, separator = ' ') =>
  command.replace('{files}', () => files.map((f) => (/^[\w./@+-]+$/.test(f) ? f : `'${f.replaceAll("'", `'\\''`)}'`)).join(separator));

export function run(command, cwd) {
  const started = Date.now();
  const env = { ...process.env, CI: '1', NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  delete env.NODE_TEST_CONTEXT;
  // Commands come from factory/config.json, and withFiles quotes the file names.
  // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  return { command, ok: r.status === 0, code: r.status, ms: Date.now() - started, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
export const tail = (text, lines = 25) => text.trimEnd().split('\n').slice(-lines).join('\n');

const evidenceFile = (root, card, name) => path.join(root, '.factory', 'evidence', String(card), `${name}.json`);
export function readEvidence(root, card, name) {
  const file = evidenceFile(root, card, name);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}
export function writeEvidence(root, card, name, data) {
  const file = evidenceFile(root, card, name);
  mkdirSync(path.dirname(file), { recursive: true });
  const record = { ...data, at: new Date().toISOString() };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  logEvidence(root, card, name, data);
  return record;
}
/** Append-only history of a card. The architect reads it when the card has to be rethought. */
export function logEvidence(root, card, name, data) {
  const file = path.join(path.dirname(evidenceFile(root, card, name)), 'log.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ name, at: new Date().toISOString(), ...data })}\n`);
}
export function readLog(root, card) {
  const file = path.join(root, '.factory', 'evidence', String(card), 'log.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
}

/** Names of the scenarios that a card must satisfy. */
export function scenarios(root, card) {
  const files = (tryGit(root, 'ls-files', `features/${pad(card)}-*.feature`) ?? '').split('\n').filter(Boolean);
  return files.flatMap((f) => [...readFileSync(path.join(root, f), 'utf8').matchAll(/^\s*Scenario(?: Outline)?:\s*(.+?)\s*$/gm)].map((m) => m[1]));
}

/** Run a CLI entry point, printing FactoryErrors without a stack trace. */
export async function main(url, fn) {
  if (!process.argv[1] || realpathSync(process.argv[1]) !== realpathSync(new URL(url))) return;
  try {
    await fn(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    console.error(`✖ ${error.message}`);
    process.exitCode = 1;
  }
}

#!/usr/bin/env node
// Installs the factory into a repo. Never overwrites your files.
//   node bin/factory.mjs init [folder] [--starter]
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const IGNORE = ['.factory/', '.claude/worktrees/', '.claude/settings.local.json'];

const walk = (dir, base = dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))]);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Add what is missing. On a conflict the value that was already there wins; lists are joined. */
export function merge(mine, theirs) {
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const seen = new Set(mine.map((v) => JSON.stringify(v)));
    return [...mine, ...theirs.filter((v) => !seen.has(JSON.stringify(v)))];
  }
  if (isObject(mine) && isObject(theirs)) {
    const out = { ...mine };
    for (const [k, v] of Object.entries(theirs)) out[k] = k in mine ? merge(mine[k], v) : v;
    return out;
  }
  return mine;
}

export function install(target, { starter = false } = {}) {
  const report = { added: [], same: [], merged: [], conflicts: [] };
  mkdirSync(target, { recursive: true });
  for (const source of [path.join(home, 'kit'), ...(starter ? [path.join(home, 'starter')] : [])]) {
    for (const rel of walk(source)) {
      if (rel === 'gitignore') continue;
      const from = path.join(source, rel);
      const to = path.join(target, rel === 'npmrc' ? '.npmrc' : rel); // npm leaves .npmrc out of packages.
      if (!existsSync(to)) {
        cpSync(from, to, { recursive: true });
        report.added.push(rel);
      } else if (readFileSync(from).equals(readFileSync(to))) {
        report.same.push(rel);
      } else if (rel === path.join('.claude', 'settings.json')) {
        const both = merge(JSON.parse(readFileSync(to, 'utf8')), JSON.parse(readFileSync(from, 'utf8')));
        writeFileSync(to, `${JSON.stringify(both, null, 2)}\n`);
        report.merged.push(rel);
      } else if (rel === 'CLAUDE.md') {
        if (!readFileSync(to, 'utf8').includes('@factory/FACTORY.md')) appendFileSync(to, `\n${readFileSync(from, 'utf8')}`);
        report.merged.push(rel);
      } else {
        cpSync(from, `${to}.factory-new`);
        report.conflicts.push(rel);
      }
    }
  }
  const ignoreFile = path.join(target, '.gitignore');
  const current = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : '';
  const wanted = [...(starter ? readFileSync(path.join(home, 'starter', 'gitignore'), 'utf8').split('\n') : []), ...IGNORE].filter(Boolean);
  const missing = wanted.filter((l) => !current.split('\n').includes(l));
  if (missing.length) writeFileSync(ignoreFile, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  return report;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== 'init') {
    console.error('Usage: agent-factory init [folder] [--starter]');
    process.exit(1);
  }
  const target = path.resolve(rest.find((a) => !a.startsWith('--')) ?? '.');
  const starter = rest.includes('--starter');
  const r = install(target, { starter });
  console.log(`✔ Factory installed in ${target}: ${r.added.length} added, ${r.merged.length} merged, ${r.same.length} unchanged.`);
  if (r.conflicts.length) console.log(`! These files already existed and were left alone. The new version is next to each one, as *.factory-new:\n${r.conflicts.map((f) => `  ${f}`).join('\n')}`);
  if (!starter) console.log('! Check "commands" and "paths" in factory/config.json, and the same commands in .github/workflows/ci.yml. They assume TypeScript, Vitest, Cucumber and Stryker.');
  console.log('\nNext: commit, push to GitHub, and follow "Start" in the agent-factory README.');
}

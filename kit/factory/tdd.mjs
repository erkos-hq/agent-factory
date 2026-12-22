// Proves that a change was built test-first. Runs in CI on every PR; the red gate reuses the proof locally.
//   node factory/tdd.mjs --base <sha> [--labels "a,b"]
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fail, filesBetween, git, loadConfig, main, matches, repoRoot, run, tail, tryGit, withFiles } from './lib.mjs';

/** Test commands that must be able to go red. Coverage is left out: a threshold miss is not a failing test. */
const testCommands = (config) => [config.commands.unit, config.commands.bdd].filter(Boolean);

export function runTests(config, cwd) {
  const results = testCommands(config).map((c) => run(c, cwd));
  return { ok: results.every((r) => r.ok), results, output: results.map((r) => `$ ${r.command}\n${tail(r.output)}`).join('\n\n') };
}

/**
 * A test must fail because the behaviour is missing, not because the test is broken: a syntax error, an unknown name,
 * a wrong import from a package, an assertion nobody waits for. A missing source file is fine, because the developer has not written it yet.
 */
export function testMistakes(root, config, files) {
  const { typecheck, lintFiles } = config.commands;
  const wrong = [];
  // The patterns come from factory/config.json.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  if (typecheck) wrong.push(...run(typecheck, root).output.split('\n').filter((l) => (config.testMistakes ?? []).some((p) => new RegExp(p).test(l))));
  // Lint now, because the developer cannot fix a test later. Rules that only complain about the missing source are noise here.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  if (lintFiles && files.length) wrong.push(...run(withFiles(lintFiles, files), root).output.split('\n').filter((l) => /^\s+\d+:\d+\s+error\b/.test(l) && !new RegExp(config.lintNoise).test(l)));
  return wrong.length ? wrong.slice(0, 10).join('\n') : null;
}

/** Each commit has one job, and the first test commit comes before the first source commit. */
export function checkCommits(root, config, base) {
  const shas = git(root, 'rev-list', '--reverse', '--no-merges', `${base}..HEAD`).split('\n').filter(Boolean);
  let firstTest = -1;
  let firstSource = -1;
  shas.forEach((sha, i) => {
    const files = git(root, 'show', '--format=', '--name-only', '--no-renames', '-z', sha).split('\0').filter(Boolean);
    const tests = files.some((f) => matches(f, config.paths.tests));
    const source = files.some((f) => matches(f, config.paths.source));
    if (tests && source) fail(`Commit ${sha.slice(0, 8)} mixes tests and source. Split it: tests first, then the code.`);
    if (tests && firstTest < 0) firstTest = i;
    if (source && firstSource < 0) firstSource = i;
  });
  if (firstSource >= 0 && firstTest > firstSource) fail('The first source commit comes before the first test commit. That is not test-first.');
}

/**
 * Take the finished branch, put the OLD source back, keep the NEW tests, and run them. They must fail.
 * The control run (new source, same place) must pass, so a broken setup cannot pass for a red test.
 */
export function redProof(root, config, base) {
  const dir = path.join(root, '.factory', 'tmp', `proof-${process.pid}`);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(root, 'worktree', 'add', '--detach', '--force', dir, 'HEAD');
  try {
    if (existsSync(path.join(root, 'node_modules'))) symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    const control = runTests(config, dir);
    if (!control.ok) fail(`The tests fail on the finished branch, so there is nothing to prove yet.\n\n${control.output}`);
    for (const f of filesBetween(dir, base).filter((x) => matches(x, config.paths.source))) {
      if (tryGit(dir, 'cat-file', '-e', `${base}:${f}`) === null) rmSync(path.join(dir, f));
      else git(dir, 'checkout', base, '--', f);
    }
    const red = runTests(config, dir);
    if (red.ok) fail('Every test passes against the OLD source. The new tests do not test the change.');
    return red;
  } finally {
    tryGit(root, 'worktree', 'remove', '--force', dir);
    rmSync(dir, { recursive: true, force: true });
    tryGit(root, 'worktree', 'prune');
  }
}

/** Deletions and wide privileges hide well in a long diff. This puts them in front of a human. */
export function checkRisk(root, config, from, labels, to = 'HEAD') {
  const { maxDeletedFiles, riskyDiff } = config.guard;
  const found = [];
  const deleted = git(root, 'diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', from, to).split('\0').filter(Boolean);
  const moved = git(root, 'diff', '--name-status', '-M', '--diff-filter=R', '-z', from, to).split('\0').filter(Boolean);
  const gone = deleted.filter((f) => !moved.includes(f));
  const tests = gone.filter((f) => matches(f, [...config.paths.tests, 'features/*.feature']));
  if (tests.length) found.push(`deletes tests: ${tests.join(', ')}`);
  if (gone.length > maxDeletedFiles) found.push(`deletes ${gone.length} files (limit ${maxDeletedFiles})`);
  for (const { files, pattern, why } of riskyDiff) {
    for (const f of filesBetween(root, from, to).filter((x) => matches(x, files) && !gone.includes(x) && !matches(x, config.paths.tests))) {
      const added = git(root, 'diff', '--no-renames', '-U0', from, to, '--', f).split('\n').filter((l) => /^\+(?!\+\+)/.test(l));
      const line = added.find((l) => new RegExp(pattern, 'i').test(l));
      if (line) found.push(`${f} ${why}: ${line.slice(1).trim().slice(0, 120)}`);
    }
  }
  if (found.length && !labels.includes('risk-accepted')) fail(`This PR needs a human decision:\n- ${found.join('\n- ')}\nIf it is intended, a human adds the label "risk-accepted".`);
  return found.length ? `Accepted by a human: ${found.join('; ')}.` : 'Nothing destructive: no deleted tests, no mass deletion, no wide privileges.';
}

export function checkPullRequest(root, config, base, labels = []) {
  const changed = filesBetween(root, git(root, 'merge-base', base, 'HEAD'));
  const from = git(root, 'merge-base', base, 'HEAD');
  const has = (globs) => changed.filter((f) => matches(f, globs));
  const notes = [];

  const guarded = has(config.paths.protected);
  if (guarded.length && !labels.includes('factory-change')) {
    fail(`This PR changes the factory's own rules (${guarded.join(', ')}). A human must add the label "factory-change".`);
  }
  notes.push(checkRisk(root, config, from, labels));
  checkCommits(root, config, from);
  notes.push('Commits keep tests and source apart, tests first.');

  const source = has(config.paths.source);
  const tests = has([...config.paths.tests, 'features/*.feature']);
  if (!source.length) return [...notes, 'No source changed, so there is no red proof to run.'];
  if (labels.includes('refactor')) {
    if (tests.length) fail(`A refactor keeps behaviour, so it may not change tests (${tests.join(', ')}).`);
    return [...notes, 'Refactor: the untouched tests are the proof.'];
  }
  if (!tests.length) fail('Source changed without a test. Add a failing test first, or ask a human for the "refactor" label.');
  redProof(root, config, from);
  return [...notes, 'Red proof: the new tests fail on the old source and pass on the new one.'];
}

await main(import.meta.url, (argv) => {
  const arg = (name) => { const i = argv.indexOf(name); return i < 0 ? '' : (argv[i + 1] ?? ''); };
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  if (!arg('--base')) fail('Usage: node factory/tdd.mjs --base <sha> [--labels "a,b"]');
  const labels = arg('--labels').split(',').map((s) => s.trim()).filter(Boolean);
  for (const note of checkPullRequest(root, config, arg('--base'), labels)) console.log(`✔ ${note}`);
});

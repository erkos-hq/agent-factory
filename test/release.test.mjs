import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { newer, nextVersion, parseCommits, planRelease, prepare, sectionOf, verify } from '../kit/factory/release.mjs';
import { repo } from './helpers.mjs';

const commit = (subject, body = '') => `abcdef1234\x1f${subject}\x1f${body}\x1e`;
const next = (from, ...subjects) => nextVersion(from, parseCommits(subjects.map((s) => (Array.isArray(s) ? commit(...s) : commit(s))).join('\n')));

describe('the next version', () => {
  it('follows from the commits', () => {
    assert.equal(next('1.2.3', 'fix(#4): a', 'test(#4): b'), '1.2.4');
    assert.equal(next('1.2.3', 'fix(#4): a', 'feat(#5): b'), '1.3.0');
    assert.equal(next('1.2.3', 'feat(#5)!: b'), '2.0.0');
    assert.equal(next('1.2.3', ['fix(#5): b', 'BREAKING CHANGE: gone']), '2.0.0');
    assert.equal(next('0.2.3', 'feat(#5)!: b'), '0.3.0');
    assert.equal(next('1.2.3', 'docs: a', 'chore: b', 'Merge pull request #3'), null);
  });
  it('reads the card from the scope, not from the PR number', () => {
    assert.deepEqual(parseCommits(commit('feat(#12): add x (#34)')).map(({ card, text }) => [card, text]), [['12', 'add x']]);
  });
  it('compares versions as numbers', () => {
    assert.ok(newer('1.10.0', '1.9.9'));
    assert.ok(!newer('1.2.0', '1.2.0'));
  });
});

describe('a release', () => {
  const world = (t, ...subjects) => {
    const c = repo(t, { branch: 'main' });
    c.commit('chore: package', { 'package.json': JSON.stringify({ name: 'x', version: '1.0.0' }), 'CHANGELOG.md': '# Changelog\n\n## 1.0.0 - 2026-01-01\n\n- Start\n' });
    c.git('tag', 'v1.0.0');
    subjects.forEach((s, i) => { c.base = c.commit(s, { [`src/f${i}.mjs`]: `${i}` }); });
    c.verify = (branch = c.git('branch', '--show-current')) => verify(c.root, c.config, c.base, branch);
    return c;
  };
  it('is prepared, checked, and not tagged', (t) => {
    const c = world(t, 'feat(#4): export to CSV', 'fix(#5): keep the time zone');
    assert.equal(planRelease(c.root, c.config).version, '1.1.0');
    assert.throws(() => prepare(c.root, c.config), /git switch -c release\/v1\.1\.0/);
    c.git('switch', '-qc', 'release/v1.1.0');
    assert.deepEqual(prepare(c.root, c.config, '2026-12-22').cards.sort(), ['4', '5']);
    const text = readFileSync(path.join(c.root, 'CHANGELOG.md'), 'utf8');
    assert.match(text, /^# Changelog\n\n## 1\.1\.0 - 2026-12-22\n\n### Added\n\n- export to CSV \(#4\)\n\n### Fixed\n\n- keep the time zone \(#5\)\n\n## 1\.0\.0/);
    assert.ok(!sectionOf(text, '1.1.0').includes('Start'));
    c.commit('chore(release): v1.1.0');
    assert.match(c.verify(), /Release 1\.1\.0/);
    assert.equal(c.git('tag'), 'v1.0.0');
  });
  it('is refused when it says something else than the commits', (t) => {
    const c = world(t, 'feat(#4)!: drop the old format');
    c.git('switch', '-qc', 'release/v2.0.0');
    prepare(c.root, c.config);
    c.commit('chore(release): v2.0.0');
    assert.throws(() => c.verify(), /still has a TODO/);
    const text = readFileSync(path.join(c.root, 'CHANGELOG.md'), 'utf8');
    c.commit('chore: text', { 'CHANGELOG.md': text.replace(/TODO.*/, 'Run convert first.') });
    assert.match(c.verify(), /Release 2\.0\.0/);
    c.commit('chore: lost', { 'CHANGELOG.md': text.replace(/TODO.*/, 'ok').replaceAll('#4', 'four') });
    assert.throws(() => c.verify(), /does not mention #4/);
    c.commit('chore: sneak', { 'src/x.mjs': '1' });
    assert.throws(() => c.verify(), /only prepares the release/);
    assert.throws(() => c.verify('release/v1.1.0'), /./);
  });
  it('is the only way to change the version', (t) => {
    const c = world(t, 'feat(#4): x');
    c.git('switch', '-qc', 'worktree-card-9');
    c.commit('chore: dep', { 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', dependencies: {} }) });
    assert.match(c.verify(), /Not a release/);
    c.commit('chore: bump', { 'package.json': JSON.stringify({ name: 'x', version: '1.1.0' }) });
    assert.throws(() => c.verify(), /Only a release PR changes the version/);
  });
});

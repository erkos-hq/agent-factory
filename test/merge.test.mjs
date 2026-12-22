import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { classify, decide, stats } from '../kit/factory/merge.mjs';
import { codeowners } from '../kit/factory/setup.mjs';
import { matches } from '../kit/factory/lib.mjs';
import { project, repo, test } from './helpers.mjs';

const kit = JSON.parse(readFileSync(path.join(project, 'kit/factory/config.json'), 'utf8'));

describe('what is low risk', () => {
  const small = { 'tests/round.test.mjs': test('round', 'round(1.234) === 1.23'), 'src/round.mjs': 'export const round = (n) => Math.round(n * 100) / 100;\n' };
  const judge = (t, files, extra = {}, prepare = () => {}) => {
    const c = repo(t);
    prepare(c);
    const base = c.git('rev-parse', 'HEAD');
    const head = c.commit('change', files);
    const config = { ...c.config, merge: { ...c.config.merge, sampleOneIn: 0, ...extra.merge } };
    return classify(c.root, config, { base, head, title: 'fix(#7): round to cents', ...extra });
  };
  it('is a small fix with its own new test', (t) => assert.deepEqual(judge(t, small).reasons, []));
  it('is a change to the docs', (t) => assert.ok(judge(t, { 'docs/guide.md': 'Use the token from the settings page.\n' }, { title: 'docs(#7): explain setup' }).eligible));

  for (const [name, files, extra, message, prepare] of [
    ['a feature', small, { title: 'feat(#7): x' }, /product decision/],
    ['a breaking fix', small, { title: 'fix(#7)!: x' }, /breaks existing users/],
    ['an unclear title', small, { title: 'Update stuff' }, /does not say what kind/],
    ['a label that asks for a human', small, { labels: ['human-review'] }, /label human-review/],
    ['a release', { 'docs/x.md': 'x' }, { branch: 'release/v1.0.0', title: 'chore(release): v1.0.0' }, /Releases are always yours/],
    ['a new dependency', { ...small, 'package.json': '{}' }, {}, /package\.json, outside the low-risk folders/],
    ['the pipeline', { '.github/workflows/ci.yml': 'x' }, {}, /outside the low-risk folders/],
    ['the rules for approval themselves', { 'factory/config.json': '{}' }, {}, /outside the low-risk folders/],
    ['a sensitive file', { 'src/authGuard.mjs': 'export const x = 1;\n' }, {}, /src\/authGuard\.mjs is sensitive/],
    ['code that opens a connection', { 'src/round.mjs': 'export const r = () => fetch("x");\n' }, {}, /touches something sensitive: export const r/],
    ['code that reads the environment', { 'src/round.mjs': 'export const r = process.env.HOME;\n' }, {}, /touches something sensitive/],
    ['a permission check that disappears', { 'src/add.mjs': 'export const add = (a, b) => a + b;\n' }, {}, /touches something sensitive: if \(!role\)/, (c) => c.commit('x', { 'src/add.mjs': 'if (!role) throw 1;\nexport const add = (a, b) => a + b;\n' })],
    ['a silenced check', { 'src/round.mjs': '// eslint-disable-next-line\nexport const r = 1;\n' }, {}, /touches something sensitive/],
    ['a changed expectation in an old test', { 'tests/add.test.mjs': test('add', 'add(1, 2) === 4') }, {}, /changes what existing tests expect: tests\/add/],
    ['a deleted file', { 'src/add.mjs': null }, {}, /deletes src\/add\.mjs/],
    ['a large change', { 'src/big.mjs': 'export const a = 1;\n'.repeat(200) }, {}, /200 changed lines outside tests \(limit 120\)/],
    ['many files', Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/f${i}.mjs`, `export const a = ${i};\n`])), {}, /7 files is a lot/],
    ['a binary file', { 'docs/x.png': '\u0000\u0001\u0002' }, {}, /binary file cannot be reviewed/],
    ['every fifth one, as a sample', small, { merge: { sampleOneIn: 1 } }, /picked as a sample/],
  ]) it(`is not ${name}`, (t) => assert.match(judge(t, files, extra, prepare).reasons.join('\n'), message));
});

describe('the decision', () => {
  const ok = { approve: true, summary: 'Rounds to cents.', reasons: [] };
  const run = (input, { labels = [], headNow = 'abc', main = 'success', today = 0 } = {}) => {
    const calls = [];
    const gh = (args) => {
      calls.push(args.join(' '));
      if (args[1] === 'view') return JSON.stringify({ headRefOid: headNow, labels: labels.map((name) => ({ name })), author: {} });
      if (args[0] === 'run') return JSON.stringify(main ? [{ conclusion: main }] : []);
      if (args[1] === 'list') return JSON.stringify(Array.from({ length: today }, (_, number) => ({ number })));
      if (/reviews$/.test(args[1])) return JSON.stringify([{ id: 9, state: 'APPROVED', user: { type: 'Bot' } }, { id: 10, state: 'APPROVED', user: { type: 'User' } }]);
      return '';
    };
    const result = decide({ pr: 3, head: 'abc', mode: 'on', eligible: true, reasons: [], verdict: ok, config: kit, today: '2026-12-22', ...input }, gh);
    return { result, calls, all: calls.join('\n') };
  };
  it('approves exactly the commit that was judged, and lets GitHub wait for the checks', () => {
    const { result, all } = run({});
    assert.equal(result, 'approved');
    assert.match(all, /reviews -f event=APPROVE -f commit_id=abc/);
    assert.match(all, /pr merge 3 --auto --squash --match-head-commit abc/);
    assert.match(all, /--add-label auto-approved/);
  });
  it('approves nothing in shadow mode', () => {
    const { result, all } = run({ mode: 'shadow' });
    assert.equal(result, 'would-approve');
    assert.doesNotMatch(all, /APPROVE|pr merge/);
    assert.match(all, /--add-label would-approve/);
  });
  for (const [name, input, world, message] of [
    ['the rules say no, even if the agent says yes', { eligible: false, reasons: ['It deletes x.'] }, {}, /- It deletes x\./],
    ['the agent says no', { verdict: { approve: false, summary: '', reasons: ['A caller expects the old value.'] } }, {}, /A caller expects/],
    ['the agent gives no answer', { verdict: null }, {}, /no clear answer/],
    ['the agent answers with something that only looks like yes', { verdict: { approve: 'true', summary: 'x', reasons: [] } }, {}, /no clear answer/],
    ['main is red', {}, { main: 'failure' }, /main is red/],
    ['the daily limit is reached', {}, { today: 5 }, /already approved for you today/],
    ['a label arrived in the meantime', {}, { labels: ['human-review'] }, /asked for a human/],
  ]) it(`goes to you when ${name}`, () => {
    const { result, all } = run(input, world);
    assert.equal(result, 'human');
    assert.match(all, message);
    assert.doesNotMatch(all, /event=APPROVE|--auto/);
  });
  it('ignores a commit that is no longer the newest', () => {
    const { result, calls } = run({}, { headNow: 'def' });
    assert.deepEqual([result, calls.length], ['outdated', 1]);
  });
  it('takes back its own approval, and never yours', () => {
    const { all } = run({ eligible: false, reasons: ['x'] }, { labels: ['auto-approved'] });
    assert.match(all, /--disable-auto/);
    assert.match(all, /reviews\/9\/dismissals/);
    assert.doesNotMatch(all, /reviews\/10\/dismissals/);
  });
  it('measures how often you agreed', () => {
    const pr = (number, state, review) => ({ number, state, reviews: review ? [{ state: review }] : [] });
    assert.deepEqual(stats([pr(1, 'MERGED'), pr(2, 'MERGED', 'CHANGES_REQUESTED'), pr(3, 'CLOSED'), pr(4, 'OPEN')]), { settled: 3, against: [2, 3] });
  });
});

describe('GitHub enforces the same limits', () => {
  /** CODEOWNERS semantics: the last matching line wins. */
  const owner = (file) => codeowners(kit, 'eduardo').split('\n').filter((l) => l && !l.startsWith('#')).reduce((found, line) => {
    const [pattern, who = null] = line.split(' ');
    const glob = pattern === '*' ? '**' : pattern.slice(1).replace(/\/$/, '/**');
    return matches(file, [glob]) ? who : found;
  }, null);
  it('makes you the owner of everything that is not low risk', () => {
    for (const f of ['package.json', '.github/workflows/ci.yml', '.github/CODEOWNERS', 'factory/config.json', '.claude/settings.json', 'CHANGELOG.md', 'src/auth.ts', 'src/user/authGuard.ts', 'src/auth/x.ts', 'infra/main.tf']) assert.equal(owner(f), '@eduardo', f);
    for (const f of ['src/round.ts', 'tests/round.test.ts', 'docs/guide.md', 'README.md', 'features/0007-x.feature']) assert.equal(owner(f), null, f);
  });
  it('the workflow never runs code from the PR, and knows the same labels', () => {
    const yml = readFileSync(path.join(project, 'kit/.github/workflows/approve.yml'), 'utf8');
    const refs = [...yml.matchAll(/^\s+ref: (.*)$/gm)].map((m) => m[1]);
    assert.ok(refs.length >= 3);
    for (const r of refs) assert.equal(r, '${{ github.event.repository.default_branch }}');
    for (const [, list] of yml.matchAll(/fromJSON\('(\[.*?\])'\)/g)) assert.deepEqual(JSON.parse(list), kit.merge.humanLabels);
    assert.doesNotMatch(yml, /npm (ci|install)/);
  });
});

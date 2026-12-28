import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { attempt, gates, mutation, packet, report, section } from '../kit/factory/gate.mjs';
import { checkPullRequest, testMistakes } from '../kit/factory/tdd.mjs';
import { head, run, withFiles, writeEvidence } from '../kit/factory/lib.mjs';
import { repo, test } from './helpers.mjs';

const card = 7;
const TEST = { 'tests/sub.test.mjs': test('sub', 'sub(3, 1) === 2') };
const CODE = { 'src/sub.mjs': 'export const sub = (a, b) => a - b;\n' };
const gate = (name, c) => writeEvidence(c.root, card, name, { sha: head(c.root), ...gates[name]({ ...c, card }) });
const say = (c, role, verdict = 'pass', extra = {}) => writeEvidence(c.root, card, role, { sha: head(c.root), verdict, findings: [], ...extra });

describe('spec gate', () => {
  const headings = ['Goals', 'Non-Goals', 'Critical User Journeys (CUJs)', 'Technical Plan (Architecture)', 'Alternatives Considered', 'Non-Functional Requirements', 'Verification Plan'];
  const design = (open = 'None') => `# X\n\n## Open Questions\n\n* ${open}\n\n${headings.map((h) => `## ${h}\n\nText.\n`).join('\n')}`;
  const files = { 'docs/designs/0007-x.md': design(), 'features/0007-x.feature': '@card-7\nFeature: X\n  Scenario: a\n    Given b\n', 'docs/designs/reviews/0007.md': 'ok' };
  it('passes a complete spec', (t) => {
    const c = repo(t);
    c.commit('docs: design', files);
    assert.equal(gate('spec', c).design, 'docs/designs/0007-x.md');
  });
  for (const [name, change, message] of [
    ['an open question', { 'docs/designs/0007-x.md': design('Which database?') }, /open questions/],
    ['an empty section', { 'docs/designs/0007-x.md': design().replace('## Goals\n\nText.', '## Goals\n\n<!-- todo -->') }, /empty sections: Goals/],
    ['no scenario', { 'features/0007-x.feature': '@card-7\nFeature: X\n' }, /no scenario/],
    ['the wrong tag', { 'features/0007-x.feature': '@card-70\nFeature: X\n  Scenario: a\n' }, /@card-7/],
  ]) it(`rejects ${name}`, (t) => {
    const c = repo(t);
    c.commit('docs: design', { ...files, ...change });
    assert.throws(() => gate('spec', c), message);
  });
  it('needs the goldfish review', (t) => {
    const c = repo(t);
    const { 'docs/designs/reviews/0007.md': _, ...rest } = files;
    c.commit('docs: design', rest);
    assert.throws(() => gate('spec', c), /goldfish review/);
  });
  it('reads a section up to the next heading of the same level', () => {
    assert.equal(section('## A\n\none\n\n### B\n\ntwo\n\n## C\n\nthree', 'A'), 'one\n\n### B\n\ntwo');
  });
});

describe('red gate', () => {
  it('passes when new tests fail and no source changed', (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    assert.deepEqual(gate('red', c).tests, ['tests/sub.test.mjs']);
  });
  it('rejects tests that already pass', (t) => {
    const c = repo(t);
    c.commit('test: vacuous', { 'tests/more.test.mjs': test('add', 'true') });
    assert.throws(() => gate('red', c), /nothing is red/);
  });
  it('rejects code written before the tests', (t) => {
    const c = repo(t);
    c.commit('feat: early', CODE);
    c.commit('test: sub', { 'tests/sub.test.mjs': test('sub', 'sub(3, 1) === 99') });
    assert.throws(() => gate('red', c), /source already changed: src\/sub\.mjs/);
  });
  it('rejects uncommitted and missing tests', (t) => {
    const c = repo(t);
    assert.throws(() => gate('red', c), /No test was added/);
    c.write('tests/x.test.mjs', '');
    assert.throws(() => gate('red', c), /Uncommitted/);
  });
  it('rejects unfinished steps, which fail without testing anything', (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    const config = { ...c.config, commands: { unit: 'echo "2 scenarios (2 undefined)"; exit 1' } };
    assert.throws(() => gate('red', { ...c, config }), /unfinished/);
  });
  it('rejects a broken test, but not one that waits for its source', (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    const typecheck = (line) => ({ ...c, config: { ...c.config, commands: { ...c.config.commands, typecheck: `echo "${line.replaceAll('"', '\\"')}"; exit 1` } } });
    for (const line of [
      `tests/a.ts(1,8): error TS1192: Module '"/x/node_modules/fast-check/lib/fast-check"' has no default export.`,
      `tests/a.ts(1,8): error TS2305: Module '"vitest"' has no exported member 'expct'.`,
      `tests/a.ts(1,8): error TS2307: Cannot find module 'vitst' or its corresponding type declarations.`,
      `tests/a.ts(1,8): error TS2304: Cannot find name 'expct'.`,
    ]) assert.throws(() => gate('red', typecheck(line)), /they are broken/, line);
    for (const line of [
      `tests/a.ts(1,8): error TS2307: Cannot find module '../src/sub.ts' or its corresponding type declarations.`,
      `tests/a.ts(1,8): error TS2305: Module '"../src/sub.ts"' has no exported member 'sub'.`,
      `tests/a.ts(9,2): error TS2554: Expected 1 arguments, but got 2.`,
    ]) assert.ok(gate('red', typecheck(line)), line);
    const lint = (line) => ({ ...c, config: { ...c.config, commands: { ...c.config.commands, lintFiles: `echo "${line}"; exit 1` } } });
    assert.throws(() => gate('red', lint('  10:5  error  Promises must be awaited  @typescript-eslint/no-floating-promises')), /they are broken/);
    assert.ok(gate('red', lint('  10:5  error  Unsafe call  @typescript-eslint/no-unsafe-call')));
  });
  it('accepts stronger tests for finished code when they kill the mutants', (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    c.commit('feat: sub', CODE);
    writeEvidence(c.root, card, 'red-start', { sha: head(c.root) });
    c.commit('test: stronger', { 'tests/sub.test.mjs': test('sub', 'sub(3, 1) === 2 && sub(1, 3) === -2') });
    assert.equal(gate('red', c).hardening, true);
    const weak = { ...c.config, commands: { ...c.config.commands, mutation: 'exit 1' } };
    assert.throws(() => gate('red', { ...c, config: weak }), /tests miss broken code/);
  });
});

describe('green, review and QA gates', () => {
  const built = (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    gate('red', c);
    c.commit('feat: sub', CODE);
    return c;
  };
  it('take a card to the end and write the PR body', (t) => {
    const c = built(t);
    gate('green', c);
    say(c, 'code-reviewer', 'pass', { findings: [{ severity: 'minor', file: 'src/sub.mjs', title: 'Name' }] });
    say(c, 'security-reviewer');
    gate('review', c);
    say(c, 'qa-verifier', 'pass', { criteria: [{ scenario: 'Subtract', result: 'pass', evidence: 'sub(3, 1) printed 2' }] });
    assert.equal(gate('qa', c).mutationScore, 88);
    const body = report({ root: c.root, card });
    assert.match(body, /^Closes #7/);
    assert.match(body, /- \[x\] Subtract: sub\(3, 1\) printed 2/);
    assert.match(body, /src\/sub\.mjs: Name \(code-reviewer\)/);
  });
  it('green rejects tests that were changed after red', (t) => {
    const c = built(t);
    c.commit('test: easier', { 'tests/sub.test.mjs': test('sub', 'true') });
    assert.throws(() => gate('green', c), /Tests changed after they went red/);
  });
  it('green rejects a card that relaxes the rules', (t) => {
    const c = built(t);
    c.commit('chore: relax', { 'vitest.config.ts': '' });
    assert.throws(() => gate('green', c), /factory's own rules/);
  });
  it('green rejects failing tests', (t) => {
    const c = built(t);
    c.commit('feat: break', { 'src/sub.mjs': 'export const sub = () => 0;\n' });
    assert.throws(() => gate('green', c), /coverage failed/);
  });
  it('a verdict does not survive a new commit', (t) => {
    const c = built(t);
    say(c, 'code-reviewer');
    say(c, 'security-reviewer');
    c.commit('feat: tweak', { 'src/sub.mjs': 'export const sub = (a, b) => a - b; // tweak\n' });
    assert.throws(() => gate('review', c), /Review again/);
  });
  it('both reviewers must pass', (t) => {
    const c = built(t);
    say(c, 'code-reviewer');
    assert.throws(() => gate('review', c), /No verdict from security-reviewer/);
    say(c, 'security-reviewer', 'fail', { findings: [{ severity: 'blocker', file: 'src/sub.mjs', title: 'Open door' }] });
    assert.throws(() => gate('review', c), /\[blocker\] src\/sub\.mjs: Open door/);
  });
  it('the review packet holds the diff and the spec, nothing else', (t) => {
    const c = built(t);
    const p = packet({ ...c, card });
    assert.equal(p.sha, head(c.root));
    assert.deepEqual(p.spec, []);
  });
});

describe('attempts at a gate', () => {
  it('stop after three failures, but mistakes in the call are free', (t) => {
    const c = { ...repo(t), card };
    c.write('tests/x.test.mjs', '');
    assert.throws(() => attempt(c, 'red'), /^(?!.*attempt)/s);
    c.commit('test: vacuous', { 'tests/x.test.mjs': test('add', 'true') });
    for (const n of [1, 2, 3]) assert.throws(() => attempt(c, 'red'), new RegExp(`attempt ${n} of 3`));
    assert.throws(() => attempt(c, 'red'), /Move the card to Rethink/);
    writeEvidence(c.root, card, 'attempts', { round: 2 });
    c.commit('test: real', TEST);
    assert.ok(attempt(c, 'red'));
  });
});

describe('risk check in CI', () => {
  const pr = (c, labels) => checkPullRequest(c.root, c.config, c.base, labels);
  for (const [name, files, message] of [
    ['a deleted test', { 'tests/add.test.mjs': null }, /deletes tests: tests\/add/],
    ['a destructive migration', { 'db/migrations/2.sql': 'ALTER TABLE a ADD b int;\nDROP TABLE users;\n' }, /destroys data[\s\S]*DROP TABLE users/],
    ['a Terraform protection switched off', { 'infra/main.tf': 'lifecycle {\n  prevent_destroy = false\n}\n' }, /removes a protection/],
    ['a role that can do everything', { 'infra/iam.json': '{ "Action": "*", "Resource": "*" }' }, /very wide privileges/],
  ]) it(`stops ${name} until a human accepts it`, (t) => {
    const c = repo(t);
    c.commit('chore: risky', files);
    assert.throws(() => pr(c), message);
    assert.match(pr(c, ['risk-accepted'])[0], /Accepted by a human/);
  });
  it('stops a mass deletion, but not a move', (t) => {
    const c = repo(t);
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`docs/${i}.md`, `Page number ${i} with enough text to be recognised when it moves.\n`]));
    c.base = c.commit('docs: many', many);
    c.git('mv', 'docs/1.md', 'docs/one.md');
    c.commit('docs: rename');
    assert.match(pr(c)[0], /Nothing destructive/);
    c.commit('docs: gone', Object.fromEntries(Object.keys(many).filter((f) => f !== 'docs/1.md').map((f) => [f, null])));
    assert.throws(() => pr(c), /deletes 11 files \(limit 10\)/);
  });
});

describe('TDD proof in CI', () => {
  const pr = (c, labels) => checkPullRequest(c.root, c.config, c.base, labels);
  it('passes a branch built test-first', (t) => {
    const c = repo(t);
    c.commit('test: sub', TEST);
    c.commit('feat: sub', CODE);
    assert.match(pr(c).at(-1), /fail on the old source and pass on the new/);
    assert.equal(c.git('worktree', 'list').split('\n').length, 1);
  });
  it('proves it for changed files too', (t) => {
    const c = repo(t);
    c.commit('test: add accepts text', { 'tests/add.test.mjs': test('add', "add('1', 2) === 3") });
    c.commit('feat: add accepts text', { 'src/add.mjs': 'export const add = (a, b) => Number(a) + Number(b);\n' });
    assert.match(pr(c).at(-1), /Red proof/);
  });
  it('rejects tests that also pass on the old source', (t) => {
    const c = repo(t);
    c.commit('test: vacuous', { 'tests/more.test.mjs': test('add', 'true') });
    c.commit('feat: sub', CODE);
    assert.throws(() => pr(c), /pass(es)? against the OLD source/);
  });
  it('rejects a broken setup instead of calling it red', (t) => {
    const c = repo(t);
    c.commit('test: sub', { 'tests/sub.test.mjs': test('sub', 'sub(3, 1) === 99') });
    c.commit('feat: sub', CODE);
    assert.throws(() => pr(c), /nothing to prove yet/);
  });
  it('rejects source without tests, mixed commits and code-first', (t) => {
    const a = repo(t);
    a.commit('feat: sub', CODE);
    assert.throws(() => pr(a), /without a test/);
    const b = repo(t);
    b.commit('feat: all at once', { ...TEST, ...CODE });
    assert.throws(() => pr(b), /mixes tests and source/);
    const c = repo(t);
    c.commit('feat: sub', CODE);
    c.commit('test: sub', TEST);
    assert.throws(() => pr(c), /not test-first/);
  });
  it('lets a labelled refactor through only with untouched tests', (t) => {
    const c = repo(t);
    c.commit('refactor: add', { 'src/add.mjs': 'export const add = (left, right) => left + right;\n' });
    assert.throws(() => pr(c), /without a test/);
    assert.match(pr(c, ['refactor']).at(-1), /untouched tests/);
    c.commit('test: sub', { 'tests/add.test.mjs': test('add', 'true') });
    assert.throws(() => pr(c, ['refactor']), /./);
  });
  it('protects its own rules', (t) => {
    const c = repo(t);
    c.commit('chore: relax', { 'factory/tdd.mjs': '' });
    assert.throws(() => pr(c), /factory-change/);
    assert.ok(pr(c, ['factory-change']));
  });
});

describe('file names in commands', () => {
  const hostile = 'src/$(touch PWNED) it\'s;$&.mjs';

  it('reach the tool as they are, and are never run', (t) => {
    const c = repo(t);
    const file = 'tests/$(touch PWNED) it\'s;$&.test.mjs';
    const echo = run(withFiles('node -p "JSON.stringify(process.argv.slice(1))" -- {files}', [file, 'tests/a.test.mjs']), c.root);
    assert.deepEqual(JSON.parse(echo.output), [file, 'tests/a.test.mjs']);
    assert.ok(!existsSync(path.join(c.root, 'PWNED')));
  });

  it('stay readable when they are ordinary', () => {
    assert.equal(withFiles('x {files}', ['src/a-b_c.ts', 'src/d.ts'], ','), 'x src/a-b_c.ts,src/d.ts');
  });

  it('are safe in the lint check and in mutation testing', (t) => {
    const c = repo(t);
    testMistakes(c.root, { ...c.config, commands: { lintFiles: 'echo {files}' } }, [hostile]);
    c.commit('hostile name', { [hostile]: 'export const a = 1;\n' });
    assert.equal(mutation(c.root, c.config), 88);
    assert.ok(!existsSync(path.join(c.root, 'PWNED')));
  });
});

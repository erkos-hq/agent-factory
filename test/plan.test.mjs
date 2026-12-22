import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { modelFor, nextTask, validatePlan, validateRethink } from '../kit/factory/plan.mjs';
import { plan, repo } from './helpers.mjs';

describe('plan', () => {
  const problems = (t, change) => {
    const c = repo(t);
    const p = structuredClone(plan());
    change(p.tasks, p, c);
    return validatePlan(p, { ...c, card: 7 }).join('\n');
  };
  it('accepts small, self-contained tasks', (t) => assert.equal(problems(t, () => {}), ''));
  for (const [name, change, message] of [
    ['a thin brief', ([a]) => { a.brief = 'Write tests.'; }, /T1: the brief is too thin/],
    ['haiku on something sensitive', ([, b]) => { b.title = 'Check the token'; }, /T2: touches something sensitive/],
    ['haiku without a pattern', ([, b]) => { delete b.signature; }, /haiku needs a "like" file/],
    ['haiku on two files', ([, b]) => { b.files.push('src/x.mjs'); }, /haiku gets exactly one file/],
    ['a named risk below opus', ([, b]) => { b.model = 'sonnet'; b.risk = ['tenant leak']; }, /names a security risk, so it needs opus/],
    ['opus without a reason', ([, b]) => { b.model = 'opus'; }, /what makes opus necessary/],
    ['a file outside the role', ([, b]) => { b.files = ['.github/workflows/ci.yml']; }, /developer may not write/],
    ['a circle', ([a, b]) => { a.after = ['T2']; b.after = ['T1']; }, /in a circle/],
    ['tests that wait for source', ([a, b]) => { a.after = ['T2']; b.after = []; }, /Tests come first/],
    ['a scenario nobody tests', (_, __, c) => c.commit('docs: f', { 'features/0007-x.feature': '@card-7\nFeature: X\n  Scenario: Subtract two numbers\n' }), /No test task covers the scenario "Subtract two numbers"/],
    ['too many tasks', (tasks) => { for (let i = 3; i < 12; i += 1) tasks.push({ ...tasks[1], id: `T${i}` }); }, /too many for one card/],
  ]) it(`rejects ${name}`, (t) => assert.match(problems(t, change), message));

  it('moves one model up after each failure, then gives up', () => {
    assert.deepEqual([0, 1, 2, 3].map((n) => modelFor({ model: 'haiku' }, n)), ['haiku', 'sonnet', 'opus', null]);
    assert.deepEqual([0, 1, 2, 3].map((n) => modelFor({ model: 'opus' }, n)), ['opus', 'opus', 'opus', null]);
  });
  it('hands out tests first, then source in order', () => {
    const { tasks } = plan();
    assert.equal(nextTask(tasks, {}).id, 'T1');
    assert.equal(nextTask([...tasks].reverse(), {}).id, 'T1');
    assert.equal(nextTask(tasks, { T1: { done: 'x' } }).id, 'T2');
    assert.equal(nextTask(tasks, { T1: { done: 'x' }, T2: { done: 'y' } }), null);
  });
});

describe('rethink', () => {
  const card = { title: 'A', route: 'full', body: 'Given a When b Then c' };
  const good = { cause: 'size', decision: 'split', why: 'x'.repeat(90), keep: 'nothing', cards: [card, card] };
  it('needs a cause, a decision and usable cards', () => {
    assert.deepEqual(validateRethink(good), []);
    assert.match(validateRethink({ ...good, cards: [card] }).join(), /at least two/);
    assert.match(validateRethink({ ...good, why: 'Bad luck.' }).join(), /had in common/);
    assert.match(validateRethink({ ...good, cards: [card, { ...card, body: 'Do it.' }] }).join(), /Given \/ When \/ Then/);
    assert.deepEqual(validateRethink({ ...good, decision: 'respec', cards: [] }), []);
  });
});

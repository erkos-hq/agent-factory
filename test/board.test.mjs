import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkMove, HUMAN, MOVES, roundAfter } from '../kit/factory/board.mjs';
import { COLUMNS } from '../kit/factory/github.mjs';
import { plan } from '../kit/factory/line.mjs';
import { plan as goodPlan, project, repo, test } from './helpers.mjs';

const config = { wip: { Green: 1 }, rounds: { full: 3, express: 2 } };
const at = (column, number = 7, labels = []) => ({ number, column, labels });
const move = (from, to, { evidence = {}, cards = [], labels = [] } = {}) =>
  checkMove({ card: at(from, 7, labels), to, cards, config, sha: 'new', evidence: (gate) => evidence[gate] ?? null });

describe('rules for moving a card', () => {
  it('knows every column', () => {
    const names = COLUMNS.map(([n]) => n);
    assert.deepEqual(Object.keys(MOVES), names);
    for (const to of Object.values(MOVES).flatMap(Object.keys)) assert.ok(names.includes(to), to);
  });
  it('keeps both approvals for the human', () => {
    const human = Object.entries(MOVES).flatMap(([from, tos]) => Object.entries(tos).filter(([, need]) => need === HUMAN).map(([to]) => `${from} → ${to}`));
    assert.deepEqual(human, ['Backlog → Ready', 'Approve spec → Ready', 'Approve merge → Done']);
    assert.throws(() => move('Approve spec', 'Ready'), /Only a human/);
  });
  it('asks for evidence of the current commit', () => {
    assert.throws(() => move('Red', 'Green'), /needs the red gate/);
    assert.throws(() => move('Red', 'Green', { evidence: { red: { sha: 'old' } } }), /Run the gate again/);
    move('Red', 'Green', { evidence: { red: { sha: 'new' } } });
  });
  it('allows no shortcuts', () => {
    assert.throws(() => move('Ready', 'Green'), /cannot go from Ready to Green/);
    assert.throws(() => move('Green', 'QA'), /cannot go/);
    assert.throws(() => move('Red', 'Shipped'), /Unknown column/);
  });
  it('limits work in progress, but never blocks rework', () => {
    const busy = { cards: [at('Green', 8)], evidence: { red: { sha: 'new' } } };
    assert.throws(() => move('Red', 'Green', busy), /Green is full \(1\/1\): #8/);
    move('Review', 'Green', busy);
  });
  it('counts a round for every step back, and starts over after a new approval', () => {
    assert.equal(roundAfter(at('Ready', 7, ['round-3']), 'Red'), 1);
    assert.equal(roundAfter(at('Red', 7, ['round-1']), 'Green'), 1);
    assert.equal(roundAfter(at('Review', 7, ['round-1']), 'Green'), 2);
    assert.equal(roundAfter(at('Green', 7, ['round-2']), 'Red'), 3);
  });
  it('sends a card to Rethink when its rounds are used', () => {
    move('Review', 'Red', { labels: ['full', 'round-2'] });
    assert.throws(() => move('Review', 'Red', { labels: ['full', 'round-3'] }), /used its 3 rounds.*Rethink/);
    assert.throws(() => move('QA', 'Green', { labels: ['express', 'round-2'] }), /used its 2 rounds/);
    move('Review', 'Rethink', { labels: ['full', 'round-3'] });
    assert.throws(() => move('Rethink', 'Design'), /needs the rethink gate/);
    assert.throws(() => move('Rethink', 'Red'), /cannot go/);
  });
  it('starts the oldest Ready cards in the free slots', () => {
    const cards = [at('Ready', 9), at('Ready', 4), { ...at('Ready', 2), labels: ['blocked'] }, at('Green', 1)];
    assert.deepEqual(plan(cards, 2).map((c) => c.number), [4]);
    assert.deepEqual(plan(cards, 1), []);
    const waiting = [20, 21, 22].map((n) => at('Approve merge', n));
    assert.deepEqual(plan([...cards, ...waiting], 2, 3), []);
    assert.deepEqual(plan([...cards, ...waiting.slice(1)], 2, 3).map((c) => c.number), [4]);
  });
});

describe('against a stand-in GitHub', () => {
  const world = (t, visibility = 'PUBLIC', branch = 'worktree-card-1') => {
    const c = repo(t, { branch });
    const file = path.join(c.root, '.git', 'gh.json');
    writeFileSync(file, JSON.stringify({ visibility, options: [{ id: 'todo', name: 'Todo' }, { id: 'wip', name: 'In Progress' }, { id: 'done', name: 'Done' }], items: [], issues: {}, rest: [], calls: [] }));
    const cli = (script, ...args) => {
      const r = spawnSync('node', [path.join(c.root, 'factory', script), ...args], { cwd: c.root, encoding: 'utf8', env: { ...process.env, FACTORY_GH: path.join(project, 'test/fake-gh.mjs'), FAKE_GH_STATE: file } });
      return { ...r, text: r.stdout + r.stderr };
    };
    return { ...c, cli, state: () => JSON.parse(readFileSync(file, 'utf8')) };
  };

  const publish = (w) => {
    const sha = w.commit('chore: board');
    w.git('remote', 'add', 'origin', w.root);
    w.git('branch', '-f', 'main', sha);
  };

  it('setup only plans until a human says --apply', (t) => {
    const w = world(t);
    assert.match(w.cli('setup.mjs').text, /Nothing changed/);
    assert.deepEqual(w.state().rest, []);
  });
  it('setup builds the board, keeps the Done automation and protects main', (t) => {
    const w = world(t);
    assert.match(w.cli('setup.mjs', '--apply').text, /One step left/);
    assert.ok(!w.state().rest.some(([, route]) => route.endsWith('/rulesets'))); // main is not locked yet.
    publish(w);
    const r = w.cli('setup.mjs', '--apply');
    assert.equal(r.status, 0, r.text);
    assert.equal(w.state().calls.filter((c) => c === 'api graphql --input -').length, 5); // The board is not created twice.
    const board = JSON.parse(readFileSync(path.join(w.root, 'factory/board.json'), 'utf8'));
    assert.equal(board.columns.Done, 'done');
    assert.equal(board.columns.Backlog, 'todo');
    assert.equal(Object.keys(board.columns).length, 11);
    const { rest } = w.state();
    const sent = (method, end) => rest.find(([m, route]) => m === method && route.endsWith(end))?.[2];
    const view = rest.find(([m, route]) => m === 'POST' && route.endsWith('/views'));
    const settings = [null, null, sent('PATCH', 'repos/o/r')];
    assert.deepEqual(sent('POST', '/actions/variables'), { name: 'ALERT_USER', value: 'eduardo' });
    const rules = rest.filter(([m, route]) => m === 'POST' && route.endsWith('/rulesets')).map(([, , body]) => body);
    assert.deepEqual([view[1], view[2].layout, view[2].vertical_group_by], ['users/1/projectsV2/5/views', 'board', [99]]);
    assert.equal(settings[2].security_and_analysis.secret_scanning_push_protection.status, 'enabled');
    assert.ok(rules[0].rules.some((x) => x.type === 'code_scanning'));
    assert.deepEqual([rules[1].target, rules[1].conditions.ref_name.include, rules[1].rules.map((x) => x.type)], ['tag', ['refs/tags/v*'], ['deletion', 'non_fast_forward', 'update']]);
    assert.deepEqual(sent('PUT', '/environments/release').reviewers, [{ type: 'User', id: 42 }]);
    assert.equal(sent('POST', '/deployment-branch-policies').name, 'main');
  });
  it('setup with approvals makes you the owner of what is not low risk, before it locks main', (t) => {
    const w = world(t);
    assert.match(w.cli('setup.mjs', '--apply', '--approvals', '1').text, /Commit and push factory\/board\.json and \.github\/CODEOWNERS/);
    assert.match(readFileSync(path.join(w.root, '.github/CODEOWNERS'), 'utf8'), /^\* @eduardo$/m);
    publish(w);
    const r = w.cli('setup.mjs', '--apply', '--approvals', '1');
    assert.equal(r.status, 0, r.text);
    const { rest } = w.state();
    const rule = rest.find(([m, x]) => m === 'POST' && x.endsWith('/rulesets'))[2].rules.find((x) => x.type === 'pull_request').parameters;
    assert.deepEqual([rule.required_approving_review_count, rule.require_code_owner_review, rule.require_last_push_approval], [1, true, true]);
    for (const name of ['approver', 'alerts']) assert.ok(rest.some(([m, x]) => m === 'PUT' && x.endsWith(`/environments/${name}`)), name);
    assert.ok(rest.some(([m, x, b]) => m === 'POST' && x.endsWith('/approver/deployment-branch-policies') && b.name === 'main'));
  });
  it('setup does not replace a CODEOWNERS that you wrote', (t) => {
    const w = world(t);
    w.write('.github/CODEOWNERS', '* @team\n');
    assert.match(w.cli('setup.mjs', '--apply', '--approvals', '1').text, /I will not replace it/);
    assert.equal(readFileSync(path.join(w.root, '.github/CODEOWNERS'), 'utf8'), '* @team\n');
    assert.match(readFileSync(path.join(w.root, '.github/CODEOWNERS.factory-new'), 'utf8'), /@eduardo/);
  });
  it('setup says what a private repo cannot have', (t) => {
    const w = world(t, 'PRIVATE');
    w.cli('setup.mjs', '--apply');
    publish(w);
    assert.match(w.cli('setup.mjs', '--apply').text, /CodeQL and dependency review need/);
    const { rest } = w.state();
    assert.ok(!rest.find(([m, r]) => m === 'POST' && r.endsWith('/rulesets'))[2].rules.some((x) => x.type === 'code_scanning'));
    assert.equal(rest.find(([, r]) => r.endsWith('/environments/release'))[2].reviewers, undefined);
  });
  const drag = (w, issue, column) => { // What you do on the board.
    const state = w.state();
    state.items.find((i) => i.issue === issue).column = column;
    writeFileSync(path.join(w.root, '.git', 'gh.json'), JSON.stringify(state));
  };
  /** An agent run, as Claude Code reports it to the hook. */
  const agent = (w, agent_type, message, work = () => {}) => {
    const send = (hook_event_name) => spawnSync('node', [path.join(w.root, 'factory/guard.mjs')], { cwd: w.root, encoding: 'utf8', input: JSON.stringify({ hook_event_name, cwd: w.root, agent_id: `${agent_type}1`, agent_type, model: 'claude-x', last_assistant_message: `\`\`\`json\n${JSON.stringify(message)}\n\`\`\`` }) });
    send('SubagentStart');
    work();
    const stop = send('SubagentStop');
    assert.equal(stop.status, 0, stop.stderr);
  };
  const start = (w, ...flags) => {
    w.cli('setup.mjs', '--apply');
    w.git('branch', '-f', 'main', w.commit('chore: board'));
    w.write('.factory/card.md', 'body');
    w.cli('board.mjs', 'add', '--title', 'Subtract', '--body-file', '.factory/card.md', ...flags);
  };
  const ok = (r, pattern) => { assert.equal(r.status, 0, r.text); assert.match(r.text, pattern); };

  it('takes a card from idea to Review, one subtask at a time', (t) => {
    const w = world(t);
    start(w, '--express');
    w.cli('board.mjs', 'add', '--title', 'Other', '--body-file', '.factory/card.md');
    assert.match(w.cli('board.mjs', 'list').text, /Backlog\n {2}#1 Subtract \[express\]\n {2}#2 Other \[full\]/);
    assert.match(w.cli('board.mjs', 'move', '1', 'Ready').text, /Only a human/);
    assert.match(w.cli('board.mjs', 'approve', '1').text, /person at a terminal/);
    drag(w, 1, 'Ready');
    assert.match(w.cli('line.mjs', '--dry-run').text, /claude --bg --agent conductor --worktree card-1 .*\/factory-build 1/);

    assert.match(w.cli('board.mjs', 'move', '1', 'Red').text, /needs the plan gate/);
    agent(w, 'architect', goodPlan());
    ok(w.cli('board.mjs', 'move', '1', 'Red'), /Ready → Red, round 1 of 2/);
    assert.deepEqual(w.state().issues[1].labels, ['express', 'round-1']);

    const next = () => JSON.parse(w.cli('plan.mjs', 'next').stdout);
    assert.deepEqual([next().id, next().role, next().model], ['T1', 'test-engineer', 'sonnet']);
    w.commit('test: sub', { 'tests/sub.test.mjs': test('sub', 'sub(3, 1) === 2') });
    ok(w.cli('plan.mjs', 'done', 'T1'), /T1 done with sonnet/);
    assert.equal(next().gate, 'red');
    ok(w.cli('gate.mjs', 'red'), /red gate passed for card 1/);
    ok(w.cli('board.mjs', 'move', '1', 'Green', '--note', 'ready'), /Red → Green/);
    assert.match(w.state().issues[1].comments.at(-1), /\*\*Red → Green\*\* at `\w{8}`, round 1 of 2\n\nready/);

    assert.equal(next().model, 'haiku');
    w.commit('feat: wrong', { 'src/sub.mjs': 'export const sub = (a) => a;\n' });
    assert.match(w.cli('plan.mjs', 'done', 'T2').text, /tests still fail[\s\S]*Try 2 of 3: start a new agent with sonnet/);
    assert.equal(next().model, 'sonnet');
    w.commit('feat: also elsewhere', { 'src/sub.mjs': 'export const sub = (a, b) => a - b;\n', 'src/extra.mjs': '' });
    assert.match(w.cli('plan.mjs', 'done', 'T2').text, /belong to other tasks: src\/extra\.mjs/);
    assert.equal(next().model, 'opus');
    w.commit('feat: right', { 'src/sub.mjs': 'export const sub = (a, b) => a - b; // minus\n' });
    ok(w.cli('plan.mjs', 'done', 'T2'), /T2 done with opus/);
    assert.equal(next().done, true);
    ok(w.cli('gate.mjs', 'green'), /green gate passed/);
    ok(w.cli('board.mjs', 'move', '1', 'Review'), /Green → Review/);

    ok(w.cli('board.mjs', 'move', '1', 'Green'), /round 2 of 2/);
    assert.deepEqual(w.state().issues[1].labels, ['express', 'round-2']);
    ok(w.cli('gate.mjs', 'green'), /green/);
    w.cli('board.mjs', 'move', '1', 'Review');
    assert.match(w.cli('board.mjs', 'move', '1', 'Red').text, /used its 2 rounds/);
  });

  it('alerts you when a card needs you, and only then', (t) => {
    const w = world(t);
    start(w);
    const alerts = () => w.state().rest.filter(([, route]) => route.endsWith('/dispatches')).map(([, , b]) => b.client_payload);
    const patch = (change) => { const s = w.state(); change(s); writeFileSync(path.join(w.root, '.git', 'gh.json'), JSON.stringify(s)); };
    const gate = (name) => spawnSync('node', ['-e', `import('./factory/lib.mjs').then((l) => l.writeEvidence('.', 1, '${name}', { sha: l.head('.') }))`], { cwd: w.root });
    ok(w.cli('board.mjs', 'move', '1', 'Design'), /Design/);
    assert.deepEqual(alerts(), []);
    gate('spec');
    ok(w.cli('board.mjs', 'move', '1', 'Approve spec', '--note', 'See the spec, @someone'), /Approve spec/);
    assert.equal(alerts().length, 1);
    assert.equal(alerts()[0].number, 1);
    assert.match(alerts()[0].text, /needs you: approve the spec[\s\S]*See the spec, @\u200bsomeone[\s\S]*\*\*Ready\*\*/);

    drag(w, 1, 'QA');
    gate('qa');
    assert.match(w.cli('board.mjs', 'move', '1', 'Approve merge').text, /no open PR for worktree-card-1/);
    patch((s) => { s.prs = [{ number: 9, url: 'u/9' }]; s.checks = 8; });
    assert.match(w.cli('board.mjs', 'move', '1', 'Approve merge').text, /not all green yet/);
    assert.equal(alerts().length, 1);
    patch((s) => { s.checks = 0; });
    ok(w.cli('board.mjs', 'move', '1', 'Approve merge'), /Approve merge/);
    assert.deepEqual([alerts()[1].number, /ready to merge[\s\S]*All checks are green/.test(alerts()[1].text)], [9, true]);
  });
  it('asks a question and marks the card, until it moves again', (t) => {
    const w = world(t);
    start(w);
    drag(w, 1, 'Green');
    assert.match(w.cli('board.mjs', 'ask', '1').text, /with --note/);
    ok(w.cli('board.mjs', 'ask', '1', '--note', 'Postgres or SQLite?'), /marked as blocked/);
    assert.ok(w.state().issues[1].labels.includes('blocked'));
    assert.match(w.state().rest.at(-1)[2].client_payload.text, /has a question[\s\S]*Postgres or SQLite\?/);
    ok(w.cli('board.mjs', 'move', '1', 'Red'), /Red/);
    assert.ok(!w.state().issues[1].labels.includes('blocked'));
  });
  it('turns a stuck card into new cards that wait for approval', (t) => {
    const w = world(t);
    start(w);
    drag(w, 1, 'Review');
    assert.match(w.cli('board.mjs', 'move', '1', 'Rethink').text, /Say why with --note/);
    ok(w.cli('board.mjs', 'move', '1', 'Rethink', '--note', 'Round 1 to 3: the same race'), /Review → Rethink/);
    assert.match(w.cli('board.mjs', 'split', '1').text, /No rethink yet/);
    ok(w.cli('gate.mjs', 'history'), /history\.md/);
    assert.match(readFileSync(path.join(w.root, '.factory/packets/1/history.md'), 'utf8'), /the same race/);
    const body = 'Given a list When it is empty Then the result is 0';
    agent(w, 'architect', { kind: 'rethink', cause: 'size', decision: 'split', why: 'Every round broke the other half of the change, because reading and writing share one lock and were changed together.', keep: 'The tests.', cards: [{ title: 'Read path', route: 'express', body }, { title: 'Write path', route: 'full', body }] });
    ok(w.cli('board.mjs', 'split', '1'), /#2: [\s\S]*#3: /);
    const { issues, items } = w.state();
    assert.deepEqual(issues[1].children, [2, 3]);
    assert.deepEqual([issues[2].labels, issues[3].labels], [['express'], ['full']]);
    assert.ok(items.slice(1).every((i) => i.column === 'Backlog'));
    ok(w.cli('board.mjs', 'move', '1', 'Backlog'), /Rethink → Backlog/);
    assert.match(w.state().rest.at(-1)[2].client_payload.text, /ran out of rounds\. The proposal: approve the smaller cards[\s\S]*share one lock/);
    assert.match(w.cli('board.mjs', 'move', '2', 'Ready').text, /Only a human/);
  });
});

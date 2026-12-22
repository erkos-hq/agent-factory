import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { check, due, refresh, reminder, send } from '../kit/factory/alerts.mjs';
import { project, repo } from './helpers.mjs';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const card = (number, column, hours, labels = []) => ({ number, column, since: ago(hours), labels, title: `Card ${number}` });
const rules = { remindAfterHours: [4, 24, 72], stuckAfterHours: 3 };
const numbers = (list) => list.map((c) => c.number);

describe('reminders', () => {
  it('come after 4, 24 and 72 hours, once each', () => {
    const at = (hours, sent = {}) => due([{ ...card(1, 'Approve merge', 0), since: ago(0) }], sent, NOW + hours * 3_600_000, rules);
    let { waiting, sent } = at(1);
    assert.deepEqual(numbers(waiting), []);
    const heard = [];
    for (let h = 1; h <= 100; h += 1) {
      ({ waiting, sent } = at(h, sent));
      if (waiting.length) heard.push(h);
    }
    assert.deepEqual(heard, [4, 24, 72]);
  });
  it('are for what waits for you, and for cards that stand still', () => {
    const { waiting, stuck } = due([
      card(1, 'Approve spec', 5), card(2, 'Rethink', 5), card(3, 'Green', 5, ['blocked']), card(4, 'Green', 5), card(5, 'Green', 1), card(6, 'Backlog', 500), card(7, 'Ready', 500), card(8, 'Done', 500),
    ], {}, NOW, rules);
    assert.deepEqual([numbers(waiting), numbers(stuck)], [[1, 2, 3], [4]]);
  });
  it('start again when a card comes back later', () => {
    const { sent } = due([card(1, 'Approve merge', 5)], {}, NOW, rules);
    assert.deepEqual(numbers(due([card(1, 'Approve merge', 6)], sent, NOW, rules).waiting), [1]);
  });
  it('are one message for all cards', () => {
    const { waiting, stuck } = due([card(1, 'Approve spec', 5), card(2, 'Approve merge', 75), card(3, 'QA', 9)], {}, NOW, rules);
    const text = reminder(waiting, stuck, { url: 'https://b' });
    assert.match(text, /2 cards are waiting for you[\s\S]*#1 Card 1: approve the spec \(5 hours\)[\s\S]*#2 Card 2: review and merge \(3 days\)[\s\S]*Not moving[\s\S]*#3 Card 3: in QA for 9 hours/);
  });
  it('are tried again when sending failed', (t) => {
    const { root, config } = repo(t);
    process.env.FACTORY_GH = '/usr/bin/false';
    t.after(() => { delete process.env.FACTORY_GH; delete process.env.FAKE_GH_STATE; });
    const go = () => check(root, config, { url: 'u' }, [card(1, 'Approve spec', 5)], NOW);
    assert.equal(go(), 0);
    // Not /usr/bin/true: it exits without reading the request, and then writing it fails now and then (EPIPE).
    const state = path.join(root, '.git', 'gh.json');
    writeFileSync(state, JSON.stringify({ rest: [], calls: [] }));
    process.env.FACTORY_GH = path.join(project, 'test/fake-gh.mjs');
    process.env.FAKE_GH_STATE = state;
    assert.equal(go(), 1);
    assert.equal(go(), 0);
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).rest.length, 1);
  });
});

describe('sending', () => {
  it('mentions nobody but you, and never breaks the work', () => {
    const calls = [];
    assert.equal(send(3, 'ask @bob', (...a) => calls.push(a)), true);
    assert.deepEqual(calls[0][2], { event_type: 'factory-alert', client_payload: { number: 3, text: 'ask @\u200bbob' } });
    assert.equal(send(3, 'x', () => { throw new Error('offline'); }), false);
  });
});

describe('refresh', () => {
  it('updates only the PRs that wait for you and are behind', () => {
    const calls = [];
    const gh = (args) => {
      calls.push(args.join(' '));
      return JSON.stringify([
        { number: 20, headRefName: 'worktree-card-1', mergeStateStatus: 'BEHIND' }, { number: 21, headRefName: 'worktree-card-2', mergeStateStatus: 'CLEAN' },
        { number: 22, headRefName: 'worktree-card-3', mergeStateStatus: 'BEHIND' }, { number: 23, headRefName: 'dependabot/x', mergeStateStatus: 'BEHIND' },
      ]);
    };
    assert.deepEqual(refresh([card(1, 'Approve merge', 1), card(2, 'Approve merge', 1), card(3, 'Green', 1)], gh), [20]);
    assert.equal(calls.at(-1), 'pr update-branch 20');
    assert.deepEqual(refresh([card(3, 'Green', 1)], () => assert.fail('no call needed')), []);
  });
});

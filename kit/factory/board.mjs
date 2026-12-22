// The kanban board. Cards are GitHub issues, columns are the Status field of a GitHub Project.
//   node factory/board.mjs list
//   node factory/board.mjs add --title "..." --body-file card.md [--express]
//   node factory/board.mjs move <card> <column> [--note "..."]
//   node factory/board.mjs split <card>            (after a rethink)
//   node factory/board.mjs ask <card> --note "..."   (stop and ask the user)
//   node factory/board.mjs approve <card>          (human only)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { currentBranch, currentCard, fail, head, loadConfig, logEvidence, main, readEvidence, repoRoot, writeEvidence } from './lib.mjs';
import { messageFor, send } from './alerts.mjs';
import { COLUMNS, comment, editLabels, gh, graphql, listCards, loadBoard, setColumn } from './github.mjs';

export const HUMAN = 'human';
// from -> to -> the evidence it needs: null for none, a gate name, or HUMAN.
export const MOVES = {
  Backlog: { Design: null, Ready: HUMAN },
  Rethink: { Design: 'rethink', Backlog: 'rethink' },
  Design: { 'Approve spec': 'spec', Backlog: null },
  'Approve spec': { Ready: HUMAN, Design: null },
  Ready: { Red: 'plan', Rethink: null, Design: null },
  Red: { Green: 'red', Rethink: null, Design: null },
  Green: { Review: 'green', Red: null, Rethink: null, Design: null },
  Review: { QA: 'review', Green: null, Red: null, Rethink: null, Design: null },
  QA: { 'Approve merge': 'qa', Green: null, Red: null, Rethink: null, Design: null },
  'Approve merge': { Done: HUMAN, Green: null, Red: null, Rethink: null, Design: null },
  Done: {},
};
const ORDER = COLUMNS.map(([name]) => name);

const back = (from, to) => ORDER.indexOf(to) < ORDER.indexOf(from);
export const roundOf = (card) => Number(card.labels.map((l) => /^round-(\d+)$/.exec(l)?.[1]).find(Boolean) ?? 0);
export const roundLimit = (card, config) => (card.labels.includes('express') ? config.rounds.express : config.rounds.full);

/** A round is one trip along the line. Entering it starts round 1, and every step back to Red or Green starts the next. */
export function roundAfter(card, to) {
  if (card.column === 'Ready' && to === 'Red') return 1;
  return ['Red', 'Green'].includes(to) && back(card.column, to) ? roundOf(card) + 1 : roundOf(card);
}

/** Throws when a move is not allowed. Pure, so every rule is unit-tested. */
export function checkMove({ card, to, cards, config, evidence, sha }) {
  const options = MOVES[card.column];
  if (!options) fail(`Card ${card.number} is in an unknown column "${card.column}".`);
  if (!ORDER.includes(to)) fail(`Unknown column "${to}". Use one of: ${ORDER.join(', ')}.`);
  if (!(to in options)) fail(`Card ${card.number} cannot go from ${card.column} to ${to}. Allowed: ${Object.keys(options).join(', ') || 'nothing'}.`);
  const need = options[to];
  if (need === HUMAN) fail(`Only a human moves a card from ${card.column} to ${to}. Drag it on the board: that is the approval.`);
  if (need) {
    const e = evidence(need);
    if (!e) fail(`${card.column} → ${to} needs the ${need} gate. Run: node factory/gate.mjs ${need} ${card.number}`);
    if (e.sha !== sha) fail(`The ${need} evidence is for ${e.sha.slice(0, 8)}, but the branch is at ${sha.slice(0, 8)}. Run the gate again.`);
  }
  const round = roundAfter(card, to);
  if (round > roundLimit(card, config)) {
    fail(`Card ${card.number} has used its ${roundLimit(card, config)} rounds. Another try would repeat them. Move it to Rethink.`);
  }
  const limit = config.wip[to];
  const busy = cards.filter((c) => c.column === to && c.number !== card.number);
  // Work going back must never be stuck behind a limit: only forward moves are counted.
  if (limit && !back(card.column, to) && busy.length >= limit) {
    fail(`${to} is full (${busy.length}/${limit}): ${busy.map((c) => `#${c.number}`).join(', ')}. Finish something first.`);
  }
}

const find = (board, number) => listCards(board).find((c) => c.number === Number(number)) ?? fail(`Card #${number} is not on the board.`);
function readyPullRequest(root) {
  const branch = currentBranch(root);
  const [pr] = JSON.parse(gh(['pr', 'list', '--state', 'open', '--head', branch ?? '', '--json', 'number,url']));
  if (!pr) fail(`There is no open PR for ${branch}. Push the branch and open it first.`);
  try { gh(['pr', 'checks', String(pr.number)]); } catch { fail(`The checks of PR #${pr.number} are not all green yet. Wait with: gh pr checks ${pr.number} --watch`); }
  return pr;
}
function createCard(board, { title, file, route }) {
  const url = gh(['issue', 'create', '--title', title, '--body-file', file, '--label', route]).split('\n').at(-1);
  const { id, number } = JSON.parse(gh(['issue', 'view', url, '--json', 'id,number']));
  const { item } = graphql('addItem', { projectId: board.projectId, contentId: id }).addProjectV2ItemById;
  setColumn(board, item.id, 'Backlog');
  return { id, number, url };
}

const commands = {
  list({ board }) {
    const cards = listCards(board);
    for (const column of ORDER) {
      const here = cards.filter((c) => c.column === column && (column !== 'Done'));
      if (here.length) console.log(`${column}\n${here.map((c) => `  #${c.number} ${c.title}${c.labels.length ? ` [${c.labels.join(', ')}]` : ''}`).join('\n')}`);
    }
    console.log(`Done: ${cards.filter((c) => c.column === 'Done').length}\n${board.url}`);
  },
  add({ board, option, flag }) {
    if (!option('--title') || !option('--body-file')) fail('Usage: board.mjs add --title "..." --body-file card.md [--express]');
    const { number, url } = createCard(board, { title: option('--title'), file: option('--body-file'), route: flag('--express') ? 'express' : 'full' });
    console.log(`✔ #${number} is in Backlog: ${url}`);
  },
  /** Turn the architect's rethink into new cards, linked under the old one. They still need your approval. */
  split({ root, board, args: [number] }) {
    const card = find(board, number);
    if (card.column !== 'Rethink') fail(`Card #${number} is in ${card.column}, not in Rethink.`);
    const { cards = [] } = readEvidence(root, card.number, 'rethink') ?? fail('No rethink yet. Start the architect.');
    if (!cards.length) fail('The rethink proposes no new cards. Move the card to Design instead.');
    if (card.labels.includes('split')) fail(`Card #${number} was already split.`);
    const dir = path.join(root, '.factory', 'cards');
    mkdirSync(dir, { recursive: true });
    const made = cards.map((c, i) => {
      const file = path.join(dir, `${number}-${i + 1}.md`);
      writeFileSync(file, `${c.body}\n\nReplaces part of #${number}.\n`);
      const created = createCard(board, { title: c.title, file, route: c.route });
      graphql('addSubIssue', { issueId: card.id, subIssueId: created.id });
      return created;
    });
    editLabels(number, { add: ['split'] });
    comment(number, `**Split** into ${made.map((m) => `#${m.number}`).join(', ')}. This card stays open until they are done.`);
    console.log(made.map((m) => `✔ #${m.number}: ${m.url}`).join('\n'));
  },
  move({ root, config, board, args: [number, ...words], option }) {
    const to = words.join(' ');
    const cards = listCards(board);
    const card = cards.find((c) => c.number === Number(number)) ?? fail(`Card #${number} is not on the board.`);
    checkMove({ card, to, cards, config, sha: head(root), evidence: (gate) => readEvidence(root, card.number, gate) });
    // You are only called when there is something to do, so the PR has to exist and be green first.
    const pr = to === 'Approve merge' ? readyPullRequest(root) : null;
    if (to === 'Rethink' && !option('--note')) fail('Say why with --note: what failed, and in which rounds.');
    const round = roundAfter(card, to);
    setColumn(board, card.item, to);
    if (round !== roundOf(card)) {
      editLabels(card.number, { add: [`round-${round}`], remove: card.labels.filter((l) => l.startsWith('round-')) });
      writeEvidence(root, card.number, 'attempts', { round });
    }
    if (to === 'Red' && currentCard(root) === card.number) writeEvidence(root, card.number, 'red-start', { sha: head(root) });
    const note = option('--note');
    logEvidence(root, card.number, 'move', { from: card.column, to, round, note: note ?? null });
    const counter = round && ['Red', 'Green'].includes(to) ? `, round ${round} of ${roundLimit(card, config)}` : '';
    comment(card.number, `**${card.column} → ${to}** at \`${head(root).slice(0, 8)}\`${counter}${note ? `\n\n${note}` : ''}`);
    if (card.labels.includes('blocked')) editLabels(card.number, { remove: ['blocked'] });
    const text = messageFor({ card, to, note, board, pr, rethink: readEvidence(root, card.number, 'rethink') });
    if (text) send(pr?.number ?? card.number, text);
    console.log(`✔ #${card.number}: ${card.column} → ${to}${counter}`);
  },
  /** For every stop that needs a person: nobody is watching the session of a card. */
  ask({ root, board, args: [number], option }) {
    const card = find(board, number);
    const note = option('--note') ?? fail('Say what the user must decide with --note.');
    editLabels(card.number, { add: ['blocked'] });
    logEvidence(root, card.number, 'ask', { note });
    send(card.number, `**Card #${card.number} has a question.** ${card.title}\n\n${note}\n\nAnswer here. Then continue in \`claude --agent conductor --worktree card-${card.number}\`.`);
    console.log(`✔ Asked about #${card.number}. The card is marked as blocked.`);
  },
  async approve({ board, args: [number] }) {
    if (!process.stdin.isTTY) fail('Approval needs a person at a terminal. You can also drag the card to Ready on the board.');
    const card = find(board, number);
    if (MOVES[card.column]?.Ready !== HUMAN) fail(`Card #${number} is in ${card.column}, so there is nothing to approve.`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`Approve #${number} "${card.title}" for the line? Type the card number: `);
    prompt.close();
    if (answer.trim() !== String(number)) fail('Not approved.');
    setColumn(board, card.item, 'Ready');
    comment(card.number, `**${card.column} → Ready**, approved by a human at the terminal.`);
    console.log(`✔ #${number} is Ready.`);
  },
};

await main(import.meta.url, async ([name, ...rest]) => {
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  if (!Object.hasOwn(commands, name ?? '')) fail(`Unknown command "${name}". Use ${Object.keys(commands).join(', ')}.`);
  const option = (key) => { const i = rest.indexOf(key); return i < 0 ? undefined : rest[i + 1]; };
  const cut = rest.findIndex((a) => a.startsWith('--'));
  await commands[name]({
    root, config, board: loadBoard(root), option, flag: (key) => rest.includes(key), args: cut < 0 ? rest : rest.slice(0, cut),
  });
});

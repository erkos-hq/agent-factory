// Tells you when the line needs you, on your phone. A person is the slowest station on this line, so nothing may wait unseen.
// GitHub does not notify you about things done with your own login, and agents may use it. So the message is posted by a
// workflow (.github/workflows/alert.yml) as the GitHub Actions bot, and it mentions you.
//   node factory/alerts.mjs test <issue>     send yourself a test
//   node factory/alerts.mjs check            remind you of what waits, and report cards that stand still
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cardFromBranch, fail, loadConfig, main, repoRoot } from './lib.mjs';
import { gh as realGh, listCards, loadBoard, rest } from './github.mjs';

const YOURS = { 'Approve spec': 'approve the spec', 'Approve merge': 'review and merge', Rethink: 'decide how to go on' };
const MOVING = ['Red', 'Green', 'Review', 'QA'];
const HOUR = 3_600_000;

/** What the message says for each way a card can reach you. Null when nobody needs to act. */
export function messageFor({ card, to, note, board, pr, rethink }) {
  const extra = note ? `\n\n${note}` : '';
  if (to === 'Approve spec') {
    return `**Card #${card.number} needs you: approve the spec.** ${card.title}${extra}\n\nTo approve, set Status to **Ready** on the [board](${board.url}) or in this issue. To change it, comment here and set Status to **Design**.`;
  }
  if (to === 'Approve merge') return `**Card #${card.number} is ready to merge.** ${card.title}\n\nAll checks are green. The evidence is in the description.${pr && note && !note.includes(pr.url) ? extra : ''}`;
  if (card.column === 'Rethink') {
    const what = { respec: 'write a new spec', split: 'approve the smaller cards that replace it', spike: 'approve one experiment', drop: 'drop it' }[rethink?.decision] ?? 'decide how to go on';
    return `**Card #${card.number} ran out of rounds. The proposal: ${what}.** ${card.title}\n\n${rethink?.why ?? ''}${extra}`;
  }
  return null;
}

/** Post through the bot. A lost alert must not undo the work, so it only warns. */
export function send(number, text, post = rest) {
  try {
    // Only the workflow may mention people. An @name in a note stays plain text.
    post('POST', 'repos/{owner}/{repo}/dispatches', { event_type: 'factory-alert', client_payload: { number, text: text.replaceAll('@', '@\u200b').slice(0, 6000) } });
    return true;
  } catch (error) {
    console.error(`! The alert for #${number} was not sent: ${error.message.split('\n')[0]}`);
    return false;
  }
}

/** Who to remind now. `sent` remembers how many reminders each wait already had. Pure, so time is easy to test. */
export function due(cards, sent, now, { remindAfterHours, stuckAfterHours }) {
  const next = {};
  const waiting = [];
  const stuck = [];
  for (const card of cards) {
    const hours = (now - Date.parse(card.since)) / HOUR;
    const key = `${card.number}:${card.column}:${card.since}`;
    const yours = YOURS[card.column] ?? (card.labels.includes('blocked') ? 'answer a question' : null);
    const steps = yours ? remindAfterHours : MOVING.includes(card.column) ? [stuckAfterHours] : [];
    const count = steps.filter((h) => hours >= h).length;
    if (count) next[key] = count;
    if (count > (sent[key] ?? 0)) (yours ? waiting : stuck).push({ ...card, hours: Math.floor(hours), yours });
  }
  return { waiting, stuck, sent: next };
}

export function reminder(waiting, stuck, board) {
  const age = (h) => (h < 48 ? `${h} hours` : `${Math.floor(h / 24)} days`);
  return [
    ...(waiting.length ? [`**${waiting.length === 1 ? 'One card is' : `${waiting.length} cards are`} waiting for you.**`, '', ...waiting.map((c) => `- #${c.number} ${c.title}: ${c.yours} (${age(c.hours)})`)] : []),
    ...(waiting.length && stuck.length ? [''] : []),
    ...(stuck.length ? ['**Not moving.** The session may have stopped. Look with `claude agents`.', '', ...stuck.map((c) => `- #${c.number} ${c.title}: in ${c.column} for ${age(c.hours)}`)] : []),
    '', `[Board](${board.url})`,
  ].join('\n');
}

/** After you merge one PR, the others are behind main and cannot merge. Update them, so that they are green when you look. */
export function refresh(cards, gh = realGh) {
  const ready = new Set(cards.filter((c) => c.column === 'Approve merge').map((c) => c.number));
  if (!ready.size) return [];
  const behind = JSON.parse(gh(['pr', 'list', '--state', 'open', '--json', 'number,headRefName,mergeStateStatus']))
    .filter((p) => p.mergeStateStatus === 'BEHIND' && ready.has(cardFromBranch(p.headRefName)));
  for (const p of behind) gh(['pr', 'update-branch', String(p.number)]);
  return behind.map((p) => p.number);
}

/** One pass, called by line.mjs every time it runs. All reminders go in one message, so that your phone buzzes once. */
export function check(root, config, board, cards, now = Date.now()) {
  const file = path.join(root, '.factory', 'alerts.json');
  const before = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { waiting, stuck, sent } = due(cards, before, now, config.alerts);
  const [first] = [...waiting, ...stuck];
  if (first && !send(first.number, reminder(waiting, stuck, board))) return 0;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(sent));
  return waiting.length + stuck.length;
}

await main(import.meta.url, ([command, number]) => {
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  if (command === 'test') {
    if (!Number(number)) fail('Usage: node factory/alerts.mjs test <issue number>');
    if (send(Number(number), '**This is a test.** If your phone showed it, alerts work.')) console.log('✔ Sent. It takes about a minute. If nothing arrives: GitHub app → Settings → Notifications → Direct mentions.');
    return;
  }
  if (command === 'check') {
    const board = loadBoard(root);
    const cards = listCards(board);
    const updated = refresh(cards);
    if (updated.length) console.log(`Updated ${updated.map((n) => `#${n}`).join(', ')} with the latest ${config.baseBranch}.`);
    console.log(`${check(root, config, board, cards)} reminder(s).`);
    return;
  }
  fail(`Unknown command "${command}". Use test or check.`);
});

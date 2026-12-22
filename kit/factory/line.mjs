// Starts the line: one background Claude Code session per Ready card, each in its own worktree.
// It also reminds you of what waits for you, so run it every few minutes (see "Alerts" in the agent-factory README).
//   node factory/line.mjs [--dry-run] [--no-start]
import { spawnSync } from 'node:child_process';
import { fail, loadConfig, main, repoRoot } from './lib.mjs';
import { check, refresh } from './alerts.mjs';
import { listCards, loadBoard } from './github.mjs';

const BUILDING = ['Red', 'Green', 'Review', 'QA'];

/** New cards start only while you keep up. Finished work that waits for a merge gets old, and conflicts with the next. */
export function plan(cards, slots, maxWaiting = Infinity) {
  if (cards.filter((c) => c.column === 'Approve merge').length >= maxWaiting) return [];
  const busy = cards.filter((c) => BUILDING.includes(c.column)).length;
  const ready = cards.filter((c) => c.column === 'Ready' && !c.labels.includes('blocked')).sort((a, b) => a.number - b.number);
  return ready.slice(0, Math.max(0, slots - busy));
}

await main(import.meta.url, (argv) => {
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  const { slots, permissionMode, maxWaitingForYou } = config.line;
  const board = loadBoard(root);
  const cards = listCards(board);
  if (!argv.includes('--dry-run')) {
    const updated = refresh(cards);
    if (updated.length) console.log(`Updated ${updated.map((n) => `#${n}`).join(', ')} with the latest ${config.baseBranch}.`);
    const reminders = check(root, config, board, cards);
    if (reminders) console.log(`Reminded you of ${reminders} card(s).`);
  }
  if (argv.includes('--no-start')) return;
  const next = plan(cards, slots, maxWaitingForYou);
  if (!next.length) return console.log(`Nothing to start: no Ready card, all ${slots} slot(s) are busy, or ${maxWaitingForYou} PRs already wait for you.`);
  for (const card of next) {
    const args = ['--bg', '--agent', 'conductor', '--worktree', `card-${card.number}`, '--name', `card-${card.number}`, '--permission-mode', permissionMode, `/factory-build ${card.number}`];
    console.log(`#${card.number} ${card.title}\n  claude ${args.join(' ')}`);
    if (argv.includes('--dry-run')) continue;
    if (spawnSync('claude', args, { cwd: root, stdio: 'inherit' }).status !== 0) fail(`Could not start card #${card.number}.`);
  }
  console.log('Watch them with: claude agents');
});

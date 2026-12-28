// Subtasks inside a card, each small enough for the cheapest model that can do it safely.
// The architect writes the plan, the guard hook validates and records it, and the conductor asks for one task at a time.
//   node factory/plan.mjs show | next | done <task>
import {
  currentCard, dirtyFiles, fail, filesBetween, head, loadConfig, main, matches, readEvidence, repoRoot, roleScope, run, scenarios, tail, withFiles, writeEvidence,
} from './lib.mjs';
import { testMistakes } from './tdd.mjs';

export const LADDER = ['haiku', 'sonnet', 'opus'];
const TRIES = 3;

/** All problems in a plan, as sentences the architect can act on. Empty when it is good. */
export function validatePlan(plan, { root, config, card }) {
  const { maxTasks, maxFiles, sensitive } = config.plan;
  const tasks = plan.tasks ?? [];
  const problems = [];
  const say = (task, text) => problems.push(`${task.id ?? '?'}: ${text}`);
  if (!Array.isArray(plan.tasks) || !tasks.length) return ['"tasks" must be a list with at least one task.'];
  if (tasks.length > maxTasks) problems.push(`${tasks.length} tasks is too many for one card (limit ${maxTasks}). Return a "rethink" that splits the card.`);
  const ids = tasks.map((t) => t.id);
  if (new Set(ids).size !== ids.length) problems.push('Task ids must be unique.');

  for (const t of tasks) {
    if (!/^T\d+$/.test(t.id ?? '')) say(t, '"id" must look like T1.');
    if (!['test-engineer', 'developer'].includes(t.role)) { say(t, '"role" must be test-engineer or developer.'); continue; }
    if (!LADDER.includes(t.model)) say(t, `"model" must be one of ${LADDER.join(', ')}.`);
    const files = t.files ?? [];
    if (!files.length || files.length > maxFiles) say(t, `name 1 to ${maxFiles} files, not ${files.length}.`);
    const foreign = files.filter((f) => !matches(f, roleScope(config, t.role)));
    if (foreign.length) say(t, `${t.role} may not write ${foreign.join(', ')}.`);
    if ((t.brief ?? '').length < 80) say(t, 'the brief is too thin. The agent sees only this and the files: give the signature, the rule and one example.');
    for (const a of t.after ?? []) if (!ids.includes(a)) say(t, `depends on unknown task ${a}.`);
    // The pattern comes from factory/config.json.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const risky = new RegExp(sensitive, 'i').test(`${t.title} ${files.join(' ')} ${t.brief}`) || (t.risk ?? []).length > 0;
    if (t.model === 'haiku') {
      if (risky) say(t, 'touches something sensitive, so it needs sonnet or opus.');
      if (files.length !== 1) say(t, 'haiku gets exactly one file.');
      if (!t.like && !t.signature) say(t, 'haiku needs a "like" file to copy from, or an exact "signature".');
    }
    if ((t.risk ?? []).length && t.model !== 'opus') say(t, 'names a security risk, so it needs opus.');
    if (t.model === 'opus' && !t.why) say(t, 'say in "why" what makes opus necessary.');
  }

  const state = {};
  const visit = (id) => {
    if (state[id] === 'open') return problems.push(`The tasks around ${id} depend on each other in a circle.`);
    if (state[id]) return undefined;
    state[id] = 'open';
    (tasks.find((t) => t.id === id)?.after ?? []).forEach(visit);
    state[id] = 'done';
    return undefined;
  };
  ids.forEach(visit);
  for (const t of tasks) {
    for (const a of t.after ?? []) if (t.role === 'test-engineer' && tasks.find((x) => x.id === a)?.role === 'developer') say(t, 'a test task cannot wait for source. Tests come first.');
  }
  const covered = tasks.filter((t) => t.role === 'test-engineer').flatMap((t) => t.scenarios ?? []);
  for (const s of scenarios(root, card)) if (!covered.includes(s)) problems.push(`No test task covers the scenario "${s}".`);
  if (!tasks.some((t) => t.role === 'test-engineer')) problems.push('There is no test task. Tests come first.');
  return problems;
}

export function validateRethink(r) {
  const problems = [];
  if (!['spec', 'architecture', 'size', 'tests', 'environment'].includes(r.cause)) problems.push('"cause" must be spec, architecture, size, tests or environment.');
  if (!['respec', 'split', 'spike', 'drop'].includes(r.decision)) problems.push('"decision" must be respec, split, spike or drop.');
  if ((r.why ?? '').length < 80) problems.push('"why" must explain what every failed round had in common, with evidence.');
  if (!r.keep) problems.push('"keep" must say what of the work so far is still good, or "nothing".');
  const cards = r.cards ?? [];
  if (r.decision === 'split' && cards.length < 2) problems.push('A split needs at least two cards.');
  if (r.decision === 'spike' && cards.length !== 1) problems.push('A spike is exactly one card, with one question to answer.');
  if (cards.length > 5) problems.push('More than five cards: split in fewer, larger steps first.');
  for (const c of cards) {
    if (!c.title || !['express', 'full'].includes(c.route)) problems.push('Every card needs "title" and "route" (express or full).');
    if (!/given[\s\S]*when[\s\S]*then/i.test(c.body ?? '')) problems.push(`"${c.title}" needs acceptance criteria as Given / When / Then.`);
  }
  return problems;
}

/** Each failed try moves one model up. Null when the tries are used. */
export function modelFor(task, failed) {
  return failed >= TRIES ? null : LADDER[Math.min(LADDER.indexOf(task.model) + failed, LADDER.length - 1)];
}

/** The task to do now: tests before source, and only when everything it waits for is done. */
export function nextTask(tasks, progress) {
  const open = tasks.filter((t) => !progress[t.id]?.done);
  const pool = open.some((t) => t.role === 'test-engineer') ? open.filter((t) => t.role === 'test-engineer') : open;
  return pool.find((t) => (t.after ?? []).every((a) => progress[a]?.done)) ?? null;
}

const commands = {
  show({ tasks, progress }) {
    for (const t of tasks) {
      const p = progress[t.id] ?? {};
      console.log(`${p.done ? '✔' : '·'} ${t.id} [${t.role}, ${p.model ?? t.model}${p.failed ? `, ${p.failed} failed` : ''}] ${t.title}`);
    }
  },
  next({ root, card, tasks, progress, save }) {
    const task = nextTask(tasks, progress);
    if (!task) return console.log(JSON.stringify({ done: true }));
    const done = tasks.filter((t) => progress[t.id]?.done);
    if (task.role === 'developer' && !readEvidence(root, card, 'red')) return console.log(JSON.stringify({ gate: 'red', note: 'All test tasks are done. Pass the red gate and move the card to Green, then ask again.' }));
    const p = progress[task.id] ?? { failed: 0 };
    const model = modelFor(task, p.failed) ?? fail(`${task.id} failed ${TRIES} times, up to the strongest model. The task is wrong, not the agent. Move the card to Rethink.`);
    save({ ...progress, [task.id]: { ...p, model, start: head(root) } });
    return console.log(JSON.stringify({ id: task.id, role: task.role, model, title: task.title, files: task.files, brief: task.brief, like: task.like, signature: task.signature, tests: task.tests, scenarios: task.scenarios, progress: `${done.length + 1} of ${tasks.length}` }, null, 2));
  },
  done({ root, config, tasks, progress, save, args: [id] }) {
    const task = tasks.find((t) => t.id === id) ?? fail(`No task ${id} in the plan.`);
    const p = progress[id]?.start ? progress[id] : fail(`Start ${id} with "next" first.`);
    const dirty = dirtyFiles(root);
    if (dirty.length) fail(`Commit first. Uncommitted: ${dirty.join(', ')}.`);
    const problem = (() => {
      const changed = filesBetween(root, p.start);
      if (!changed.length) return 'nothing was changed.';
      const extra = changed.filter((f) => !task.files.includes(f));
      if (extra.length) return `it changed files that belong to other tasks: ${extra.join(', ')}.`;
      const mistakes = task.role === 'test-engineer' ? testMistakes(root, config, task.files) : null;
      if (mistakes) return `the test itself is broken:\n${mistakes}`;
      const tests = (task.role === 'developer' ? task.tests ?? [] : task.files).filter((f) => /\.test\.\w+$/.test(f));
      if (!tests.length || !config.commands.unitFiles) return null;
      const r = run(withFiles(config.commands.unitFiles, tests), root);
      if (task.role === 'developer' && !r.ok) return `its tests still fail.\n\n${tail(r.output, 30)}`;
      if (task.role === 'test-engineer' && r.ok) return 'its tests already pass, so they do not test anything new.';
      return null;
    })();
    if (!problem) {
      save({ ...progress, [id]: { ...p, done: head(root) } });
      return console.log(`✔ ${id} done with ${p.model}.`);
    }
    const failed = p.failed + 1;
    save({ ...progress, [id]: { ...p, failed, start: undefined } });
    const next = modelFor(task, failed);
    return fail(`${id} failed: ${problem}\n\n${next ? `Try ${failed + 1} of ${TRIES}: start a new agent with ${next}. Give it this message.` : 'That was the last try. Move the card to Rethink.'}`);
  },
};

await main(import.meta.url, ([name, ...args]) => {
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  const card = currentCard(root) ?? fail('Work in `claude --worktree card-<n>`.');
  if (!Object.hasOwn(commands, name ?? '')) fail(`Unknown command "${name}". Use ${Object.keys(commands).join(', ')}.`);
  const { tasks } = readEvidence(root, card, 'plan') ?? fail('No plan yet. Start the architect.');
  const progress = readEvidence(root, card, 'progress')?.tasks ?? {};
  commands[name]({ root, config, card, tasks, progress, args, save: (t) => writeEvidence(root, card, 'progress', { tasks: t }) });
});

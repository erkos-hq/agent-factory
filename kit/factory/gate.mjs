// Quality gates. Each gate runs the real tools and writes evidence that board.mjs asks for.
//   node factory/gate.mjs <spec|red|green|packet|review|qa|report|history> [card]
//   node factory/gate.mjs mutation
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  currentCard, dirtyFiles, FactoryError, fail, filesBetween, git, head, loadConfig, logEvidence, main, matches, mergeBase, pad, readEvidence, readLog, repoRoot,
  run, tail, tryGit, withFiles, writeEvidence,
} from './lib.mjs';
import { checkCommits, runTests, testMistakes } from './tdd.mjs';

const tracked = (root, glob) => (tryGit(root, 'ls-files', glob) ?? '').split('\n').filter(Boolean);
/** Fail with the end of the output, and keep all of it where an agent can read it. */
const failRun = (root, name, message, r) => {
  const log = path.join('.factory', 'logs', `${name}.log`);
  mkdirSync(path.join(root, '.factory', 'logs'), { recursive: true });
  writeFileSync(path.join(root, log), r.output);
  fail(`${message} Full output: ${log}\n\n${tail(r.output, 40)}`);
};
/** A mistake in how the gate was called. It does not cost an attempt. */
class NotReady extends FactoryError {}
const notReady = (message) => { throw new NotReady(message); };
const clean = (root) => {
  const dirty = dirtyFiles(root);
  if (dirty.length) notReady(`Commit first. Uncommitted: ${dirty.join(', ')}.`);
};

/** Markdown without comments, as GitHub shows it: a comment that starts a line and is never closed hides everything after it. */
function withoutComments(text) {
  let shown = '';
  let at = 0;
  for (;;) {
    const start = text.indexOf('<!--', at);
    if (start < 0) return shown + text.slice(at);
    const end = text.indexOf('-->', start + 4);
    if (end < 0) return shown + (/(^|\n) {0,3}$/.test(text.slice(0, start)) ? text.slice(at, start) : text.slice(at));
    shown += text.slice(at, start);
    at = end + 3;
  }
}

/** Text under a markdown heading, without comments. Null when the heading is missing. */
export function section(markdown, heading) {
  const lines = withoutComments(markdown).split('\n');
  const start = lines.findIndex((l) => /^#{2,4}\s/.test(l) && l.replace(/^#+\s*/, '').toLowerCase().startsWith(heading.toLowerCase()));
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((l, i) => i > start && /^#+\s/.test(l) && l.match(/^#+/)[0].length <= level);
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

export const gates = {
  /** The design is complete enough for a human to approve and for a stranger to build. */
  spec({ root, config, card }) {
    const [design] = tracked(root, `docs/designs/${pad(card)}-*.md`);
    if (!design) fail(`Commit the approved EGM design as docs/designs/${pad(card)}-<name>.md.`);
    const text = readFileSync(path.join(root, design), 'utf8');
    const empty = config.spec.requiredHeadings.filter((h) => !section(text, h));
    if (empty.length) fail(`${design} has missing or empty sections: ${empty.join(', ')}.`);
    const open = section(text, 'Open Questions');
    if (open && !/^[\s*-]*none\.?$/i.test(open)) fail(`${design} still has open questions. Resolve them with the user, then write "None".`);
    const [feature] = tracked(root, `features/${pad(card)}-*.feature`);
    if (!feature) fail(`Turn the Critical User Journeys into features/${pad(card)}-<name>.feature.`);
    const gherkin = readFileSync(path.join(root, feature), 'utf8');
    // The card is a number.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    if (!new RegExp(`@card-${card}\\b`).test(gherkin)) fail(`Tag ${feature} with @card-${card}.`);
    if (!/^\s*Scenario( Outline)?:/m.test(gherkin)) fail(`${feature} has no scenario.`);
    const review = `docs/designs/reviews/${pad(card)}.md`;
    if (!tracked(root, review).length) fail(`Commit the EGM goldfish review as ${review}.`);
    clean(root);
    return { design, feature, review };
  },

  /** New tests exist, only tests changed, and they fail for a real reason. */
  red({ root, config, card }) {
    clean(root);
    const since = readEvidence(root, card, 'red-start')?.sha ?? mergeBase(root, config); // Set when the card enters Red.
    const changed = filesBetween(root, since);
    const tests = changed.filter((f) => matches(f, config.paths.tests));
    const source = changed.filter((f) => matches(f, config.paths.source));
    if (!tests.length) fail('No test was added or changed.');
    if (source.length) fail(`Red comes before code, but source already changed: ${source.join(', ')}.`);
    const result = runTests(config, root);
    if (result.ok) {
      // QA can send a card back because the tests are weak, not the code. Then the proof is the mutants, not a red run.
      if (!sourceOf(root, config).length) fail('Every test passes, so nothing is red. Test the behaviour that does not exist yet.');
      return { tests, hardening: true, failing: [], mutationScore: mutation(root, config) };
    }
    const all = result.results.map((r) => r.output).join('\n');
    // The patterns come from factory/config.json.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const reject = config.redRejects.find((p) => new RegExp(p).test(all));
    if (reject) fail(`This is not a red test, it is an unfinished one (matched /${reject}/).\n\n${result.output}`);
    const mistakes = testMistakes(root, config, tests.filter((f) => existsSync(path.join(root, f))));
    if (mistakes) fail(`The tests fail because they are broken, not because behaviour is missing:\n${mistakes}`);
    return { tests, failing: result.results.filter((r) => !r.ok).map((r) => r.command), output: tail(result.output, 60) };
  },

  /** The code passes everything, and the tests are still the ones that were red. */
  green({ root, config, card }) {
    clean(root);
    const red = readEvidence(root, card, 'red') ?? notReady('Pass the red gate first.');
    const touched = filesBetween(root, red.sha).filter((f) => matches(f, [...config.paths.tests, 'features/*.feature']));
    if (touched.length) fail(`Tests changed after they went red: ${touched.join(', ')}. Send the card back to Red instead.`);
    const ruled = filesBetween(root, mergeBase(root, config)).filter((f) => matches(f, config.paths.protected));
    if (ruled.length) fail(`This card changes the factory's own rules: ${ruled.join(', ')}. Do that in a separate PR.`);
    checkCommits(root, config, mergeBase(root, config));
    const checks = ['typecheck', 'lint', 'coverage', 'bdd'].filter((n) => config.commands[n]).map((name) => {
      const r = run(config.commands[name], root);
      if (!r.ok) failRun(root, name, `${name} failed: ${r.command}.`, r);
      return { name, ms: r.ms };
    });
    return { checks };
  },

  /** Both goldfish reviewers passed this exact commit. */
  review: ({ root, card }) => verdicts(root, card, ['code-reviewer', 'security-reviewer']),

  /** QA passed this exact commit, and the tests are strong enough to notice broken code. */
  qa({ root, config, card }) {
    const { findings } = verdicts(root, card, ['qa-verifier']);
    return { findings, mutationScore: mutation(root, config) };
  },
};

const sourceOf = (root, config) => filesBetween(root, mergeBase(root, config))
  .filter((f) => matches(f, config.paths.source) && existsSync(path.join(root, f)));

/** Break the changed source on purpose and check that the tests notice. Returns the score, null when there is nothing to mutate. */
export function mutation(root, config) {
  const files = sourceOf(root, config);
  if (!files.length || !config.commands.mutation) return null;
  const r = run(withFiles(config.commands.mutation, files, ','), root);
  if (!r.ok) failRun(root, 'mutation', 'Mutation testing failed: the tests miss broken code.', r);
  const score = r.output.match(/All files\s*\|\s*([\d.]+)/)?.[1];
  return score ? Number(score) : null;
}

function verdicts(root, card, roles) {
  const sha = head(root);
  const findings = [];
  for (const role of roles) {
    const e = readEvidence(root, card, role) ?? fail(`No verdict from ${role} yet.`);
    if (e.sha !== sha) fail(`The ${role} verdict is for ${e.sha.slice(0, 8)}, but the branch is at ${sha.slice(0, 8)}. Review again.`);
    if (e.verdict !== 'pass') fail(`${role} said "fail":\n${e.findings.map((f) => `- [${f.severity}] ${f.file}: ${f.title}`).join('\n')}`);
    findings.push(...e.findings.map((f) => ({ role, ...f })));
  }
  return { findings };
}

/** Run a gate, and count the failures. An agent that keeps failing the same gate needs a new idea, not another try. */
export function attempt(context, name) {
  const { root, card, config } = context;
  const max = config.rounds.gateAttempts;
  const attempts = readEvidence(root, card, 'attempts') ?? {};
  const used = attempts[name] ?? 0;
  const counted = ['red', 'green', 'qa'].includes(name);
  if (counted && used >= max) fail(`The ${name} gate failed ${max} times in this round. Move the card to Rethink, or start a new round if there is one left.`);
  try {
    const evidence = writeEvidence(root, card, name, { sha: head(root), ...gates[name](context) });
    if (used) writeEvidence(root, card, 'attempts', { ...attempts, [name]: 0 });
    return evidence;
  } catch (error) {
    if (!counted || error instanceof NotReady || !(error instanceof FactoryError)) throw error;
    writeEvidence(root, card, 'attempts', { ...attempts, [name]: used + 1 });
    logEvidence(root, card, 'gate-failed', { gate: name, attempt: used + 1, message: error.message.slice(0, 2000) });
    throw new FactoryError(`${error.message}\n\nFailed attempt ${used + 1} of ${max} at the ${name} gate in this round.`);
  }
}

/** What happened to the card so far, for the architect. Reviewers never get this file. */
export function history({ root, card }) {
  const lines = readLog(root, card).flatMap((e) => {
    if (e.name === 'move') return [`\n## ${e.from} → ${e.to}${e.round ? ` (round ${e.round})` : ''}`, ...(e.note ? [e.note] : [])];
    if (e.name === 'gate-failed') return [`- Gate ${e.gate} failed, attempt ${e.attempt}: ${e.message.split('\n')[0]}`];
    if (e.verdict) return [`- ${e.name}: ${e.verdict}`, ...e.findings.map((f) => `  - [${f.severity}] ${f.file}: ${f.title}. ${f.why ?? ''}`)];
    if (e.name === 'agent') return [`- ${e.role} ran with ${e.model ?? 'an unknown model'}`];
    return [];
  });
  const file = path.join('.factory', 'packets', String(card), 'history.md');
  mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(root, file), `# History of card ${card}\n${lines.join('\n')}\n`);
  return file;
}

/** Everything a goldfish may see, in files, so that no chat history leaks into the review. */
export function packet({ root, config, card }) {
  const base = mergeBase(root, config);
  const dir = path.join(root, '.factory', 'packets', String(card));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'diff.patch'), `${git(root, 'diff', '--no-renames', base, 'HEAD')}\n`);
  writeFileSync(path.join(dir, 'files.txt'), `${filesBetween(root, base).join('\n')}\n`);
  const spec = [...tracked(root, `docs/designs/${pad(card)}-*.md`), ...tracked(root, `features/${pad(card)}-*.feature`)];
  return { dir: path.relative(root, dir), spec, sha: head(root) };
}

/** Evidence as markdown, for the PR body. */
export function report({ root, card }) {
  const e = (name) => readEvidence(root, card, name) ?? fail(`No ${name} evidence for card ${card}.`);
  const [red, green, review, qa, verifier] = [e('red'), e('green'), e('review'), e('qa'), e('qa-verifier')];
  const minor = [...review.findings, ...qa.findings];
  const models = Object.entries(readLog(root, card).filter((x) => x.name === 'agent').reduce((n, x) => ({ ...n, [x.model ?? 'unknown']: (n[x.model ?? 'unknown'] ?? 0) + 1 }), {}));
  const round = readEvidence(root, card, 'attempts')?.round ?? 1;
  return [
    `Closes #${card}`, '',
    '## Evidence', '',
    '| Gate | Commit | Result |', '| :- | :- | :- |',
    `| Red | \`${red.sha.slice(0, 8)}\` | ${red.tests.length} test file(s) ${red.hardening ? 'made stronger, proven by mutants' : 'failing before the code'} |`,
    `| Green | \`${green.sha.slice(0, 8)}\` | ${green.checks.map((c) => c.name).join(', ')} passed, tests unchanged since Red |`,
    `| Review | \`${review.sha.slice(0, 8)}\` | code and security reviewers passed |`,
    `| QA | \`${qa.sha.slice(0, 8)}\` | ${verifier.criteria.length} scenario(s) verified, mutation score ${qa.mutationScore ?? 'n/a'} |`, '',
    `Finished in round ${round}.${models.length ? ` Agent runs by model: ${models.map(([m, n]) => `${m} ${n}`).join(', ')}.` : ''}`, '',
    '## Acceptance criteria', '',
    ...verifier.criteria.map((c) => `- [x] ${c.scenario}: ${c.evidence}`), '',
    '## Minor findings left open', '',
    ...(minor.length ? minor.map((f) => `- ${f.file}: ${f.title} (${f.role})`) : ['None.']), '',
  ].join('\n');
}

await main(import.meta.url, ([name, cardArg]) => {
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  if (name === 'mutation') { // For CI, where there is no card and no evidence folder.
    const score = mutation(root, config);
    return console.log(score === null ? '✔ No source changed, nothing to mutate.' : `✔ Mutation score ${score}%.`);
  }
  const card = Number(cardArg ?? currentCard(root));
  if (!card) fail('No card. Work in `claude --worktree card-<n>`, or pass the card number.');
  const context = { root, config, card };
  if (name === 'packet') return console.log(JSON.stringify(packet(context), null, 2));
  if (name === 'report') return console.log(report(context));
  if (name === 'history') return console.log(history(context));
  if (!Object.hasOwn(gates, name ?? '')) fail(`Unknown gate "${name}". Use ${Object.keys(gates).join(', ')}, packet, report or history.`);
  const evidence = attempt(context, name);
  console.log(`✔ ${name} gate passed for card ${card} at ${evidence.sha.slice(0, 8)}.`);
});

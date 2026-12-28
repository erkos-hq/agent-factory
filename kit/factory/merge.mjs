// Decides which pull requests may be approved without you. Runs in CI, from the code on the base branch, never from the PR.
// Three votes, and each one can only say "ask the human": these rules, the approver agent, and GitHub's own rules.
//   node factory/merge.mjs classify --base <sha> --head <sha> --title "..." --labels "a,b" --branch <name>
//   node factory/merge.mjs decide --pr <n> --head <sha> --mode shadow|on
//   node factory/merge.mjs stats          how often you agreed with the approver while it was in shadow mode
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, git, loadConfig, main, matches, repoRoot } from './lib.mjs';
import { gh as realGh } from './github.mjs';
import { checkRisk } from './tdd.mjs';

/** Why this change needs a human. An empty list means low risk. When in doubt, a rule adds a reason. */
export function classify(root, config, { base, head, title, labels = [], branch = '' }) {
  const rules = config.merge;
  const reasons = [];
  const from = git(root, 'merge-base', base, head);
  const list = (...args) => git(root, 'diff', '--no-renames', '-z', ...args, from, head).split('\0').filter(Boolean);
  const files = list('--name-only');
  const isTest = (f) => matches(f, [...config.paths.tests, 'features/*.feature']);

  const held = labels.filter((l) => rules.humanLabels.includes(l));
  if (held.length) reasons.push(`It has the label ${held.join(', ')}.`);
  if (/^release\//.test(branch)) reasons.push('Releases are always yours.');
  const type = /^(\w+)(?:\([^)]*\))?(!)?: /.exec(title);
  if (!type) reasons.push('The title does not say what kind of change this is.');
  else if (type[2]) reasons.push('It breaks existing users.');
  else if (!rules.types.includes(type[1])) reasons.push(`A "${type[1]}" change is a product decision.`);

  const outside = files.filter((f) => !matches(f, rules.paths));
  if (outside.length) reasons.push(`It changes ${outside.slice(0, 5).join(', ')}, outside the low-risk folders.`);
  const sensitive = files.filter((f) => matches(f.toLowerCase(), rules.sensitivePaths));
  if (sensitive.length) reasons.push(`${sensitive.join(', ')} is sensitive.`);
  const gone = list('--name-only', '--diff-filter=D');
  if (gone.length) reasons.push(`It deletes ${gone.join(', ')}.`);

  const count = git(root, 'diff', '--no-renames', '--numstat', from, head).split('\n').filter(Boolean).map((l) => l.split('\t'));
  const lines = count.filter(([, , f]) => !isTest(f)).reduce((n, [a, d]) => n + (a === '-' ? Infinity : Number(a) + Number(d)), 0);
  if (files.length > rules.maxFiles) reasons.push(`${files.length} files is a lot to approve unseen (limit ${rules.maxFiles}).`);
  if (lines > rules.maxLines) reasons.push(`${lines === Infinity ? 'A binary file cannot be reviewed' : `${lines} changed lines outside tests`} (limit ${rules.maxLines}).`);
  if (!files.length) reasons.push('It changes nothing.');

  const weaker = count.filter(([, d, f]) => isTest(f) && d !== '0').map(([, , f]) => f);
  if (weaker.length) reasons.push(`It changes what existing tests expect: ${weaker.join(', ')}.`);
  for (const f of files.filter((x) => !isTest(x) && !/\.md$/.test(x))) {
    const added = git(root, 'diff', '--no-renames', '-U0', from, head, '--', f).split('\n').filter((l) => /^[+-](?!\+\+|--)/.test(l));
    // The pattern comes from factory/config.json.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const hit = added.find((l) => new RegExp(rules.sensitiveCode, 'i').test(l));
    if (hit) reasons.push(`${f} touches something sensitive: ${hit.slice(1).trim().slice(0, 100)}`);
  }
  try { checkRisk(root, config, from, [], head); } catch (error) { reasons.push(error.message.split('\n')[1]?.slice(2) ?? error.message); }

  // One in every few goes to you anyway. Without samples nobody would notice the approver getting worse.
  if (!reasons.length && rules.sampleOneIn > 0 && Number.parseInt(head.slice(0, 8), 16) % rules.sampleOneIn === 0) reasons.push('It is low risk, but this one was picked as a sample for you to check.');
  return { eligible: reasons.length === 0, reasons, files, lines };
}

/** Act on the votes. `gh` is a parameter so that every path is tested without GitHub. */
export function decide({ pr, head, mode, eligible, reasons, verdict, config, today = new Date().toISOString().slice(0, 10) }, gh) {
  const why = [...reasons];
  if (eligible && verdict?.approve !== true) why.push(...(verdict?.reasons?.length ? verdict.reasons : ['The approver gave no clear answer.']));
  const now = JSON.parse(gh(['pr', 'view', String(pr), '--json', 'headRefOid,labels,author']));
  if (now.headRefOid !== head) return 'outdated'; // A newer push has its own run.
  if (now.labels.some((l) => config.merge.humanLabels.includes(l.name)) && !why.length) why.push('Someone asked for a human.');
  if (!why.length) {
    const [last] = JSON.parse(gh(['run', 'list', '--workflow', 'ci.yml', '--branch', config.baseBranch, '--status', 'completed', '--limit', '1', '--json', 'conclusion']));
    if (last && last.conclusion !== 'success') why.push(`${config.baseBranch} is red. Nothing merges by itself until it is fixed.`);
    const done = JSON.parse(gh(['pr', 'list', '--state', 'merged', '--label', 'auto-approved', '--search', `merged:>=${today}`, '--json', 'number']));
    if (done.length >= config.merge.maxPerDay) why.push(`${done.length} PRs were already approved for you today (limit ${config.merge.maxPerDay}).`);
  }
  const approved = !why.length;
  const live = mode === 'on';
  const say = (text) => gh(['pr', 'comment', String(pr), '--edit-last', '--create-if-none', '--body', text]);
  const label = live ? 'auto-approved' : 'would-approve';

  if (approved) {
    if (live) {
      gh(['api', '--method', 'POST', `repos/{owner}/{repo}/pulls/${pr}/reviews`, '-f', 'event=APPROVE', '-f', `commit_id=${head}`, '-f', `body=${verdict.summary}`]);
      gh(['pr', 'merge', String(pr), '--auto', '--squash', '--match-head-commit', head]);
    }
    gh(['pr', 'edit', String(pr), '--add-label', label]);
    say(`${live ? '**Approved for you.** It merges when all checks are green.' : '**I would approve this.** Shadow mode: nothing was approved, please decide as usual.'}\n\n${verdict.summary}\n\nTo stop it, add the label \`human-review\`.`);
    return live ? 'approved' : 'would-approve';
  }
  if (live) { // Take back an earlier approval, for example when a label was added later.
    if (now.labels.some((l) => l.name === 'auto-approved')) {
      gh(['pr', 'merge', String(pr), '--disable-auto']);
      const mine = JSON.parse(gh(['api', `repos/{owner}/{repo}/pulls/${pr}/reviews`])).filter((r) => r.state === 'APPROVED' && r.user.type === 'Bot');
      for (const r of mine) gh(['api', '--method', 'PUT', `repos/{owner}/{repo}/pulls/${pr}/reviews/${r.id}/dismissals`, '-f', 'message=This needs a human.', '-f', 'event=DISMISS']);
    }
  }
  if (now.labels.some((l) => l.name === label)) gh(['pr', 'edit', String(pr), '--remove-label', label]);
  say(`**This one is for you.**\n\n${why.map((r) => `- ${r}`).join('\n')}`);
  return 'human';
}

export function stats(prs) {
  const settled = prs.filter((p) => p.state !== 'OPEN');
  const against = settled.filter((p) => p.state === 'CLOSED' || p.reviews.some((r) => r.state === 'CHANGES_REQUESTED'));
  return { settled: settled.length, against: against.map((p) => p.number) };
}

await main(import.meta.url, ([command, ...rest]) => {
  const arg = (name) => { const i = rest.indexOf(name); return i < 0 ? '' : rest[i + 1] ?? ''; };
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  const dir = path.join(root, '.factory', 'approver');
  const file = (name) => path.join(dir, name);
  if (command === 'classify') {
    const input = { base: arg('--base'), head: arg('--head'), title: arg('--title'), branch: arg('--branch'), labels: arg('--labels').split(',').filter(Boolean) };
    const result = classify(root, config, input);
    const from = git(root, 'merge-base', input.base, input.head);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file('result.json'), JSON.stringify(result));
    writeFileSync(file('diff.patch'), `${git(root, 'diff', '--no-renames', from, input.head)}\n`);
    const card = /\(#(\d+)\)/.exec(input.title)?.[1]?.padStart(4, '0');
    const specs = card ? git(root, 'ls-tree', '-r', '--name-only', input.head).split('\n').filter((f) => new RegExp(`^(docs/designs|features)/${card}-`).test(f)) : [];
    writeFileSync(file('spec.md'), specs.map((f) => `# ${f}\n\n${git(root, 'show', `${input.head}:${f}`)}\n`).join('\n') || 'This card has no spec file.\n');
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `eligible=${result.eligible}\n`);
    return console.log(result.eligible ? '✔ Low risk. The approver agent reads it next.' : `For the human:\n- ${result.reasons.join('\n- ')}`);
  }
  if (command === 'decide') {
    const { eligible, reasons } = existsSync(file('result.json')) ? JSON.parse(readFileSync(file('result.json'), 'utf8')) : { eligible: false, reasons: ['The rules could not be checked.'] };
    let verdict = null;
    try { verdict = JSON.parse(process.env.VERDICT || 'null'); } catch { /* No clear answer means the human decides. */ }
    if (!['shadow', 'on'].includes(arg('--mode'))) fail('Use --mode shadow or --mode on.');
    return console.log(decide({ pr: Number(arg('--pr')), head: arg('--head'), mode: arg('--mode'), eligible, reasons, verdict, config }, realGh));
  }
  if (command === 'stats') {
    const { settled, against } = stats(JSON.parse(realGh(['pr', 'list', '--state', 'all', '--label', 'would-approve', '--limit', '500', '--json', 'number,state,reviews'])));
    console.log(`You decided ${settled} PRs that the approver would have approved. You disagreed with ${against.length}${against.length ? `: ${against.map((n) => `#${n}`).join(', ')}` : ''}.`);
    return console.log(settled < 20 ? `Wait for at least 20 before you switch it on (${20 - settled} to go).` : against.length ? 'Look at those first, and turn the reason into a rule in factory/config.json.' : 'You can switch it on: set the repository variable AUTO_APPROVE to "on".');
  }
  return fail(`Unknown command "${command}". Use classify, decide or stats.`);
});

// One-time GitHub setup, run by a human. Without --apply it only prints the plan. Safe to run again.
//   node factory/setup.mjs [--apply] [--approvals 1] [--title "..."] [--rewrite-codeowners]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, loadConfig, main, repoRoot, tryGit } from './lib.mjs';
import { COLUMNS, gh, graphql, rest, saveBoard } from './github.mjs';

export const LABELS = [
  ['full', '5319E7', 'Needs a design and a goldfish review before Ready'],
  ['express', '0E8A16', 'Small card: acceptance criteria are enough'],
  ['blocked', 'B60205', 'The line stopped and needs a decision from you'],
  ['split', 'C5DEF5', 'Replaced by smaller cards, see its sub-issues'],
  ['round-1', 'EDEDED', 'First trip along the line'],
  ['round-2', 'F9D0C4', 'Second round'],
  ['round-3', 'E99695', 'Last round before Rethink'],
  ['human-review', '1D76DB', 'The approver agent leaves this PR to you'],
  ['auto-approved', '0E8A16', 'Low risk: approved by the approver agent'],
  ['would-approve', 'BFDADC', 'Shadow mode: the approver agent would have approved this'],
  ['risk-accepted', 'D93F0B', 'HUMAN: the deletions or privileges in this PR are intended'],
  ['refactor', 'FBCA04', 'HUMAN: behaviour does not change, so no red proof'],
  ['factory-change', 'D93F0B', "HUMAN: allows a PR to change the factory's own rules"],
];

export function ruleset({ baseBranch, approvals, codeScanning }) {
  return {
    name: 'factory', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: [`refs/heads/${baseBranch}`], exclude: [] } },
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      { type: 'pull_request', parameters: {
        required_approving_review_count: approvals, dismiss_stale_reviews_on_push: true,
        require_code_owner_review: approvals > 0, require_last_push_approval: approvals > 0,
        required_review_thread_resolution: true,
      } },
      { type: 'required_status_checks', parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'factory-gate' }, { context: 'security-gate' }],
      } },
      ...(codeScanning ? [{ type: 'code_scanning', parameters: { code_scanning_tools: [
        { tool: 'CodeQL', alerts_threshold: 'errors', security_alerts_threshold: 'high_or_higher' },
      ] } }] : []),
    ],
  };
}

/** A published version never moves. The pipeline can still create new tags. */
export const tagRuleset = (prefix) => ({
  name: 'factory-tags', target: 'tag', enforcement: 'active',
  conditions: { ref_name: { include: [`refs/tags/${prefix}*`], exclude: [] } },
  rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'update' }],
});

/** The last stop before the tag. Required reviewers exist on public repos, and on private ones only with Enterprise. */
export const releaseEnvironment = (isPublic, userId) => ({
  ...(isPublic ? { reviewers: [{ type: 'User', id: userId }], prevent_self_review: false } : {}),
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
});

/**
 * GitHub's own copy of the low-risk folders. Everything has you as its owner, the low-risk folders have nobody, and the
 * sensitive files in them have you again. The last matching line wins. An approval by a bot never replaces an owner's.
 */
export function codeowners(config, login) {
  const pattern = (glob) => `/${glob.replace(/\/\*\*$/, '/')}`;
  return [
    '# Written by factory/setup.mjs from "merge" in factory/config.json.',
    `* @${login}`, '',
    '# Low risk: another reviewer is enough.', ...config.merge.paths.map(pattern), '',
    '# Sensitive files inside them: you.', ...config.merge.sensitivePaths.map((g) => `${pattern(g)} @${login}`), '',
  ].join('\n');
}

/** Rename what GitHub created and keep its option ids, so its own "closed → Done" automation survives. */
export function columnOptions(existing) {
  const keep = { Backlog: 'Todo', Done: 'Done' };
  return COLUMNS.map(([name, color, description]) => {
    const id = existing.find((o) => o.name === name || o.name === keep[name])?.id;
    return { ...(id ? { id } : {}), name, color, description };
  });
}

export const boardView = (statusField) => ({ name: 'Factory', layout: 'board', vertical_group_by: [statusField], filter: 'is:issue' });

await main(import.meta.url, (argv) => {
  const apply = argv.includes('--apply');
  const option = (key, other) => { const i = argv.indexOf(key); return i < 0 ? other : argv[i + 1]; };
  const root = repoRoot(process.cwd());
  const config = root && loadConfig(root);
  if (!config) fail('Run this inside a repo that has factory/config.json.');
  const approvals = Number(option('--approvals', 0));
  const slug = JSON.parse(gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
  const [owner, name] = slug.split('/');
  const repo = graphql('repo', { owner, name }).repository;
  const isPublic = repo.visibility === 'PUBLIC';
  const codeScanning = isPublic || argv.includes('--code-security');
  const title = option('--title', `${name} factory`);

  console.log(`Repository: ${slug} (${repo.visibility.toLowerCase()})`);
  console.log(`1. Labels: ${LABELS.map(([l]) => l).join(', ')}`);
  console.log(`2. Project "${title}" with columns: ${COLUMNS.map(([c]) => c).join(' → ')}`);
  console.log(`3. Ruleset on ${config.baseBranch}: PR required, ${approvals} approval(s), factory-gate and security-gate must pass${codeScanning ? ', no high CodeQL alerts' : ''}`);
  console.log(`4. Tags ${config.release.tagPrefix}* cannot be moved or deleted, and a "release" environment${isPublic ? ' that waits for your approval' : ''}`);
  console.log('5. Alerts mention you when a card needs you');
  console.log(`6. Merged branches are deleted${isPublic ? ', secret scanning and push protection on' : ''}`);
  if (!codeScanning) console.log('! Private repo: CodeQL and dependency review need an organization on GitHub Team or Enterprise with Code Security. Use --code-security if you have it. Semgrep, npm audit and gitleaks run either way.');
  if (!apply) return console.log('\nNothing changed. Add --apply to do it.');

  for (const [label, color, description] of LABELS) gh(['label', 'create', label, '--color', color, '--description', description, '--force']);
  console.log('✔ Labels');

  if (existsSync(path.join(root, 'factory', 'board.json'))) {
    console.log('✔ Board already set up (factory/board.json)');
  } else {
    const project = graphql('createProject', { ownerId: repo.owner.id, repositoryId: repo.id, title }).createProjectV2.projectV2;
    const field = graphql('statusField', { projectId: project.id }).node.field;
    const { options } = graphql('setColumns', { fieldId: field.id, options: columnOptions(field.options) }).updateProjectV2Field.projectV2Field;
    saveBoard(root, {
      url: project.url, projectId: project.id, statusFieldId: field.id,
      columns: Object.fromEntries(options.map((o) => [o.name, o.id])),
    });
    const scope = repo.owner.__typename === 'Organization' ? `orgs/${owner}` : `users/${repo.owner.databaseId}`;
    try {
      rest('POST', `${scope}/projectsV2/${project.number}/views`, boardView(field.databaseId));
    } catch (error) {
      console.log(`! Could not create the board view (${error.message.split('\n')[0]}). On the project page: New view → Board.`);
    }
    console.log(`✔ Board: ${project.url}`);
  }
  const who = rest('GET', 'user').login;
  const variables = `repos/${slug}/actions/variables`;
  if (!rest('GET', variables)?.variables?.some((v) => v.name === 'ALERT_USER')) rest('POST', variables, { name: 'ALERT_USER', value: who });
  console.log(`✔ Alerts go to @${who}. Try it: node factory/alerts.mjs test <issue>`);

  // After the ruleset, main only takes pull requests. So these files have to get there first.
  const first = ['factory/board.json'];
  if (approvals > 0) {
    first.push('.github/CODEOWNERS');
    const file = path.join(root, '.github', 'CODEOWNERS');
    const text = codeowners(config, rest('GET', 'user').login);
    if (existsSync(file) && !readFileSync(file, 'utf8').startsWith(text.split('\n')[0])) {
      writeFileSync(`${file}.factory-new`, text);
      fail('You already have a .github/CODEOWNERS, and I will not replace it. Merge it with CODEOWNERS.factory-new, keep the first line of the new file on top, and run this again.');
    }
    if (!existsSync(file) || argv.includes('--rewrite-codeowners')) writeFileSync(file, text);
  }
  tryGit(root, 'fetch', '--quiet', 'origin', config.baseBranch);
  const missing = first.filter((f) => tryGit(root, 'show', `origin/${config.baseBranch}:${f}`) !== readFileSync(path.join(root, f), 'utf8').trimEnd());
  if (missing.length) {
    return console.log(`\nOne step left. Commit and push ${missing.join(' and ')} to ${config.baseBranch}, then run this again to lock the branch.`);
  }

  rest('PATCH', `repos/${slug}`, {
    delete_branch_on_merge: true,
    allow_auto_merge: true,
    ...(isPublic ? { security_and_analysis: { secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'enabled' } } } : {}),
  });
  const existing = rest('GET', `repos/${slug}/rulesets`);
  const put = (body) => {
    const old = existing.find((r) => r.name === body.name);
    if (old) rest('PUT', `repos/${slug}/rulesets/${old.id}`, body);
    else rest('POST', `repos/${slug}/rulesets`, body);
  };
  try {
    put(ruleset({ baseBranch: config.baseBranch, approvals, codeScanning }));
    put(tagRuleset(config.release.tagPrefix));
    rest('PUT', `repos/${slug}/environments/release`, releaseEnvironment(isPublic, isPublic ? rest('GET', 'user').id : null));
    // The approver's key lives here. Only workflows from the base branch can read it, so a PR cannot approve itself.
    rest('PUT', `repos/${slug}/environments/approver`, releaseEnvironment(false));
    rest('PUT', `repos/${slug}/environments/alerts`, releaseEnvironment(false)); // Keys for Slack, Telegram or WhatsApp.
    for (const name of ['release', 'approver', 'alerts']) {
      const policies = `repos/${slug}/environments/${name}/deployment-branch-policies`;
      if (!rest('GET', policies)?.branch_policies?.some((b) => b.name === config.baseBranch)) rest('POST', policies, { name: config.baseBranch, type: 'branch' });
    }
    console.log('✔ Rules for the branch and the tags, and the release environment');
  } catch (error) {
    fail(`${error.message}\nWithout the ruleset nothing stops a merge with red checks. Private repos need GitHub Pro, Team or Enterprise for rulesets.`);
  }
});

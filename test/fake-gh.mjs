#!/usr/bin/env node
// Stands in for the gh CLI. It keeps a project in a JSON file and answers the calls that github.mjs makes.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
const input = args.includes('--input') ? JSON.parse(readFileSync(0, 'utf8')) : null;
const arg = (k) => args[args.indexOf(k) + 1];
const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v));
const field = () => ({ id: 'F', databaseId: 99, options: state.options });

if (args[0] === 'api' && args[1] === 'graphql') {
  const { query, variables: v } = input;
  const name = ['createProjectV2', 'updateProjectV2ItemFieldValue', 'updateProjectV2Field', 'addProjectV2ItemById', 'addSubIssue', 'items(first', 'field(name', 'repository('].find((k) => query.includes(k));
  if (name === 'repository(') out({ data: { repository: { id: 'R', visibility: state.visibility, owner: { __typename: 'User', login: 'o', id: 'O', databaseId: 1 } } } });
  if (name === 'createProjectV2') out({ data: { createProjectV2: { projectV2: { id: 'P', number: 5, url: 'https://github.com/users/o/projects/5' } } } });
  if (name === 'field(name') out({ data: { node: { field: field() } } });
  if (name === 'updateProjectV2Field') {
    state.options = v.options.map((o, i) => ({ id: o.id ?? `new${i}`, name: o.name }));
    out({ data: { updateProjectV2Field: { projectV2Field: field() } } });
  }
  if (name === 'addProjectV2ItemById') {
    state.items.push({ id: `I${v.contentId}`, issue: Number(v.contentId), column: null });
    out({ data: { addProjectV2ItemById: { item: { id: `I${v.contentId}` } } } });
  }
  if (name === 'addSubIssue') {
    (state.issues[v.issueId].children ??= []).push(Number(v.subIssueId));
    out({ data: { addSubIssue: { subIssue: { number: Number(v.subIssueId) } } } });
  }
  if (name === 'updateProjectV2ItemFieldValue') {
    state.items.find((i) => i.id === v.itemId).column = state.options.find((o) => o.id === v.optionId).name;
    out({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: v.itemId } } } });
  }
  if (name === 'items(first') {
    // One card per page, so paging is exercised.
    const at = Number(v.after ?? 0);
    const nodes = state.items.slice(at, at + 1).map((i) => ({
      id: i.id, fieldValueByName: i.column && { name: i.column, updatedAt: i.since ?? '2026-12-22T00:00:00Z' },
      content: { id: String(i.issue), number: i.issue, title: state.issues[i.issue].title, url: `u/${i.issue}`, state: 'OPEN', labels: { nodes: state.issues[i.issue].labels.map((name) => ({ name })) } },
    }));
    out({ data: { node: { items: { nodes, pageInfo: { hasNextPage: at + 1 < state.items.length, endCursor: String(at + 1) } } } } });
  }
} else if (args[0] === 'issue' && args[1] === 'create') {
  const n = Object.keys(state.issues).length + 1;
  state.issues[n] = { title: arg('--title'), labels: [arg('--label')], comments: [] };
  out(`https://github.com/o/r/issues/${n}`);
} else if (args[0] === 'issue' && args[1] === 'view') out({ id: args[2].split('/').at(-1), number: Number(args[2].split('/').at(-1)) });
else if (args[0] === 'issue' && args[1] === 'edit') {
  const issue = state.issues[args[2]];
  const list = (k) => (args.includes(k) ? arg(k).split(',') : []);
  issue.labels = [...issue.labels.filter((l) => !list('--remove-label').includes(l)), ...list('--add-label')];
}
else if (args[0] === 'issue' && args[1] === 'comment') state.issues[args[2]].comments.push(arg('--body'));
else if (args[0] === 'pr' && args[1] === 'list') out(state.prs ?? []);
else if (args[0] === 'pr' && args[1] === 'checks') process.exitCode = state.checks ?? 0;
else if (args[0] === 'repo' && args[1] === 'view') out({ nameWithOwner: 'o/r' });
else if (args[0] === 'api') {
  state.rest.push([arg('--method'), args[3], input]);
  const get = arg('--method') === 'GET';
  out(get && args[3].endsWith('/rulesets') ? [] : get && args[3] === 'user' ? { id: 42, login: 'eduardo' } : {});
}
writeFileSync(file, JSON.stringify(state));

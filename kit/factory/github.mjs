// The only file that talks to GitHub. It uses the gh CLI, so it acts with whatever identity gh is signed in as.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail } from './lib.mjs';

export const COLUMNS = [
  ['Backlog', 'GRAY', 'Cards from the product manager, not started'],
  ['Rethink', 'RED', 'Out of rounds: the architect finds out why, and proposes a new spec or new cards'],
  ['Design', 'PURPLE', 'The elephant writes the spec with you, goldfish review it'],
  ['Approve spec', 'ORANGE', 'YOU: read the spec, then drag the card to Ready'],
  ['Ready', 'BLUE', 'Approved by you, waiting for the line'],
  ['Red', 'RED', 'The test engineer writes tests that fail'],
  ['Green', 'GREEN', 'The developer makes them pass'],
  ['Review', 'YELLOW', 'Code and security goldfish read the diff'],
  ['QA', 'PINK', 'QA verifies every scenario, mutation testing checks the tests'],
  ['Approve merge', 'ORANGE', 'YOU, or the approver agent for low-risk PRs if you switched it on'],
  ['Done', 'GRAY', 'Merged'],
];

export const QUERIES = {
  repo: `query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      id visibility
      owner { __typename login id ... on User { databaseId } ... on Organization { databaseId } }
    }
  }`,
  createProject: `mutation($ownerId: ID!, $repositoryId: ID!, $title: String!) {
    createProjectV2(input: { ownerId: $ownerId, repositoryId: $repositoryId, title: $title }) {
      projectV2 { id number url }
    }
  }`,
  statusField: `query($projectId: ID!) {
    node(id: $projectId) { ... on ProjectV2 { field(name: "Status") {
      ... on ProjectV2SingleSelectField { id databaseId options { id name } }
    } } }
  }`,
  setColumns: `mutation($fieldId: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]!) {
    updateProjectV2Field(input: { fieldId: $fieldId, singleSelectOptions: $options }) {
      projectV2Field { ... on ProjectV2SingleSelectField { id options { id name } } }
    }
  }`,
  addItem: `mutation($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
  }`,
  moveItem: `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId }
    }) { projectV2Item { id } }
  }`,
  addSubIssue: `mutation($issueId: ID!, $subIssueId: ID!) {
    addSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId }) { subIssue { number } }
  }`,
  cards: `query($projectId: ID!, $after: String) {
    node(id: $projectId) { ... on ProjectV2 { items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt } }
        content { ... on Issue { id number title url state labels(first: 20) { nodes { name } } } }
      }
    } } }
  }`,
};

export function gh(args, input) {
  const bin = process.env.FACTORY_GH ?? 'gh';
  const r = spawnSync(bin, args, { encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), maxBuffer: 64 * 1024 * 1024 });
  if (r.error) fail(`Cannot run ${bin}: ${r.error.message}. Install the GitHub CLI and run "gh auth login".`);
  if (r.status !== 0) {
    const text = `${r.stderr}${r.stdout}`.trim();
    const hint = /scope|INSUFFICIENT_SCOPES/i.test(text) ? '\nRun: gh auth refresh -s project' : '';
    fail(`gh ${args.slice(0, 3).join(' ')} failed: ${text}${hint}`);
  }
  return r.stdout.trim();
}
export function graphql(name, variables) {
  const body = JSON.parse(gh(['api', 'graphql', '--input', '-'], { query: QUERIES[name], variables }));
  if (body.errors) fail(`GitHub rejected ${name}: ${body.errors.map((e) => e.message).join('; ')}`);
  return body.data;
}
export const rest = (method, route, body) => {
  const out = gh(['api', '--method', method, route, ...(body ? ['--input', '-'] : [])], body);
  return out ? JSON.parse(out) : null;
};

const boardFile = (root) => path.join(root, 'factory', 'board.json');
export const saveBoard = (root, board) => writeFileSync(boardFile(root), `${JSON.stringify(board, null, 2)}\n`);
export function loadBoard(root) {
  try { return JSON.parse(readFileSync(boardFile(root), 'utf8')); } catch { return fail('No board yet. A human runs: node factory/setup.mjs --apply'); }
}

export function listCards(board) {
  const cards = [];
  let after = null;
  do {
    const { items } = graphql('cards', { projectId: board.projectId, after }).node;
    for (const n of items.nodes) {
      if (!n.content?.number) continue;
      cards.push({
        item: n.id, id: n.content.id, number: n.content.number, title: n.content.title, url: n.content.url, state: n.content.state,
        labels: n.content.labels.nodes.map((l) => l.name), column: n.fieldValueByName?.name ?? 'Backlog', since: n.fieldValueByName?.updatedAt ?? null,
      });
    }
    after = items.pageInfo.hasNextPage ? items.pageInfo.endCursor : null;
  } while (after);
  return cards;
}
export const setColumn = (board, item, column) => graphql('moveItem', {
  projectId: board.projectId, itemId: item, fieldId: board.statusFieldId, optionId: board.columns[column],
});
export const editLabels = (number, { add = [], remove = [] }) => gh(['issue', 'edit', String(number),
  ...(add.length ? ['--add-label', add.join(',')] : []), ...(remove.length ? ['--remove-label', remove.join(',')] : [])]);
export const comment = (number, body) => gh(['issue', 'comment', String(number), '--body', body]);

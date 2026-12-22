import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { install } from '../bin/factory.mjs';

export const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** A real git repo with the kit in it. Its "test runner" is a tiny Node script, so each test takes milliseconds. */
export function repo(t, { branch = 'worktree-card-7' } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'factory-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = (message, files = {}) => {
    for (const [f, text] of Object.entries(files)) (text === null ? rmSync(path.join(root, f)) : write(f, text));
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  install(root);
  const config = {
    ...JSON.parse(execFileSync('cat', [path.join(root, 'factory/config.json')], { encoding: 'utf8' })),
    commands: { unit: 'node --test "tests/*.test.mjs"', unitFiles: 'node --test {files}', coverage: 'node --test "tests/*.test.mjs"', mutation: 'node mutate.mjs {files}' },
  };
  write('factory/config.json', JSON.stringify(config));
  write('mutate.mjs', 'console.log("All files | 88.00 |");');
  commit('base', { 'src/add.mjs': 'export const add = (a, b) => a + b;\n', 'tests/add.test.mjs': test('add', 'add(1, 2) === 3') });
  const base = git('rev-parse', 'HEAD');
  if (branch !== 'main') git('checkout', '-qb', branch);
  return { root, git, write, commit, config, base };
}

export const test = (name, expression) =>
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { ${name} } from '../src/${name}.mjs';\ntest('${name}', () => assert.ok(${expression}));\n`;
/** A plan that passes validation: one test task, one source task. */
export const plan = (extra = {}) => ({
  kind: 'plan',
  tasks: [
    { id: 'T1', role: 'test-engineer', model: 'sonnet', title: 'Test sub', files: ['tests/sub.test.mjs'], after: [], scenarios: [], brief: 'sub(a, b) returns a minus b. Example: sub(3, 1) gives 2. Negative results are allowed, there is no bad input.' },
    { id: 'T2', role: 'developer', model: 'haiku', title: 'Write sub', files: ['src/sub.mjs'], after: ['T1'], tests: ['tests/sub.test.mjs'], signature: 'export const sub = (a, b) => number', brief: 'sub(a, b) returns a minus b. Example: sub(3, 1) gives 2. Copy the shape of src/add.mjs, one exported arrow function.' },
  ],
  ...extra,
});
export const verdict = (v) => `Report.\n\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\`\n`;

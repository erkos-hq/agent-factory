import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { install } from '../bin/factory.mjs';
import { project } from './helpers.mjs';

const folder = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, read: (f) => readFileSync(path.join(dir, f), 'utf8'), write: (f, s) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); } };
};

describe('installer', () => {
  it('can run twice', (t) => {
    const { dir, read } = folder(t);
    install(dir, { starter: true });
    const again = install(dir, { starter: true });
    assert.deepEqual([again.added, again.conflicts, again.merged], [[], [], []]);
    assert.equal(read('.gitignore').match(/\.factory\//g).length, 1);
  });
  it('keeps what a repo already has', (t) => {
    const { dir, read, write } = folder(t);
    write('CLAUDE.md', '# Mine\n');
    write('.github/workflows/ci.yml', 'mine');
    write('.claude/settings.json', JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(make *)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }));
    const r = install(dir);
    assert.deepEqual(r.conflicts, [path.join('.github', 'workflows', 'ci.yml')]);
    assert.equal(read('.github/workflows/ci.yml'), 'mine');
    assert.ok(existsSync(path.join(dir, '.github/workflows/ci.yml.factory-new')));
    assert.match(read('CLAUDE.md'), /^# Mine\n[\s\S]*@factory\/FACTORY\.md/);
    const s = JSON.parse(read('.claude/settings.json'));
    assert.equal(s.model, 'opus');
    assert.ok(s.permissions.allow.includes('Bash(make *)') && s.permissions.allow.includes('Bash(npm ci)'));
    assert.equal(s.hooks.PreToolUse.length, 2);
  });
});

describe('the kit is consistent', () => {
  const kit = path.join(project, 'kit');
  const read = (f) => readFileSync(path.join(kit, f), 'utf8');
  const config = JSON.parse(read('factory/config.json'));
  const field = (text, name) => text.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1];

  it('every role has an agent, and the tools match the role', () => {
    const agents = readdirSync(path.join(kit, '.claude/agents')).map((f) => read(`.claude/agents/${f}`));
    assert.deepEqual(agents.map((a) => field(a, 'name')).sort(), Object.keys(config.roles).sort());
    for (const a of agents) {
      const role = config.roles[field(a, 'name')];
      const tools = field(a, 'tools').split(', ');
      assert.equal(tools.includes('Write'), role.write.length > 0, `${field(a, 'name')} tools`);
      assert.equal(tools.some((x) => x.startsWith('Agent')), field(a, 'name') === 'conductor');
      assert.ok(['haiku', 'sonnet', 'opus'].includes(field(a, 'model')));
      if (role.verdict || role.plan) assert.equal(field(a, 'omitClaudeMd'), 'true', `${field(a, 'name')} must be a goldfish`);
    }
  });
  it('the sandbox is on, cannot be left, and keeps the rules read-only', () => {
    const { sandbox, permissions } = JSON.parse(read('.claude/settings.json'));
    assert.deepEqual([sandbox.enabled, sandbox.failIfUnavailable, sandbox.allowUnsandboxedCommands], [true, true, false]);
    assert.deepEqual(sandbox.filesystem.denyWrite, ['./factory', './.claude', './.github']);
    assert.equal(permissions.disableBypassPermissionsMode, 'disable');
  });
  it('outside code is pinned to a commit', () => {
    const { extraKnownMarketplaces } = JSON.parse(read('.claude/settings.json'));
    for (const [name, m] of Object.entries(extraKnownMarketplaces)) assert.match(m.source.ref, /^[0-9a-f]{40}$/, name);
  });
  it('CI runs the same commands as the local gates', () => {
    const ci = read('.github/workflows/ci.yml');
    for (const name of ['typecheck', 'lint', 'coverage', 'bdd']) assert.ok(ci.includes(config.commands[name]), name);
  });
  it('every action is pinned to a commit', () => {
    for (const f of readdirSync(path.join(kit, '.github/workflows'))) {
      for (const [, ref] of read(`.github/workflows/${f}`).matchAll(/uses: \S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/, f);
    }
  });
});

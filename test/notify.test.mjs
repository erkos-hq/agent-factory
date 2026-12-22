import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { messageFor } from '../kit/factory/alerts.mjs';
import { CHANNELS, headline, notify } from '../kit/factory/notify.mjs';
import { project } from './helpers.mjs';

const env = {
  SLACK_WEBHOOK_URL: 'https://hooks.slack.test/secret1', TELEGRAM_BOT_TOKEN: '1:secret2', TELEGRAM_CHAT_ID: '42',
  WHATSAPP_TOKEN: 'secret3', WHATSAPP_PHONE_NUMBER_ID: '99', WHATSAPP_TO: '5511999999999',
};
const message = { line: 'Card #7 is <ready> & waiting', url: 'https://github.com/o/r/issues/7' };
const answer = (status = 200, text = 'ok') => ({ ok: status < 300, status, text: async () => text });
const run = async (names, reply = () => answer(), e = env) => {
  const calls = [];
  const problems = await notify(names, message, e, async (url, init) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return reply(url); });
  return { calls, problems };
};

describe('other channels', () => {
  it('send one line and a link, never the details', () => {
    const text = messageFor({ card: { number: 7, title: 'Export', column: 'Design' }, to: 'Approve spec', note: 'Secret plan', board: { url: 'https://b' } });
    assert.equal(headline(text), 'Card #7 needs you: approve the spec. Export');
    assert.equal(headline('\n**2 cards** [wait](https://x)\u200b  for\tyou\n\n- a'), '2 cards wait for you');
  });
  it('speak each service\'s own format', async () => {
    const { calls: [slack, telegram, whatsapp], problems } = await run(['slack', 'telegram', 'whatsapp']);
    assert.deepEqual(problems, []);
    assert.deepEqual(slack.body, { text: 'Card #7 is &lt;ready&gt; &amp; waiting\n<https://github.com/o/r/issues/7|Open on GitHub>' });
    assert.equal(telegram.url, 'https://api.telegram.org/bot1:secret2/sendMessage');
    assert.deepEqual([telegram.body.chat_id, telegram.body.text], ['42', `${message.line}\n${message.url}`]);
    assert.equal(whatsapp.headers.authorization, 'Bearer secret3');
    assert.deepEqual(whatsapp.body.template.components[0].parameters.map((p) => p.text), [message.line, message.url]);
  });
  it('do not stop each other, and say what is wrong without a secret', async () => {
    const { calls, problems } = await run(['slack', 'telegram', 'pigeon'], (url) => (url.includes('slack') ? answer(403, 'no access for secret1 via https://hooks.slack.test/secret1') : answer()));
    assert.equal(calls.length, 2);
    assert.deepEqual(problems.map((p) => p.split(':')[0]), ['slack', 'pigeon']);
    assert.ok(!problems.join().includes('hooks.slack.test'));
    const offline = await notify(['telegram'], message, env, async () => { throw new TypeError('fetch failed https://api.telegram.org/bot1:secret2'); });
    assert.deepEqual(offline, ['telegram: no connection (TypeError).']);
  });
  it('name the missing secret', async () => {
    const { calls, problems } = await run(['telegram'], undefined, { TELEGRAM_BOT_TOKEN: 'x' });
    assert.deepEqual([calls.length, problems], [0, ['telegram: add TELEGRAM_CHAT_ID to the "alerts" environment.']]);
  });
  it('get every secret from the workflow', () => {
    const yml = readFileSync(path.join(project, 'kit/.github/workflows/alert.yml'), 'utf8');
    for (const key of Object.values(CHANNELS).flatMap((c) => c.needs)) assert.ok(yml.includes(`${key}: \${{ secrets.${key} }}`), key);
  });
  it('work over a real connection', async (t) => {
    const seen = [];
    const server = createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }).on('end', () => { seen.push(JSON.parse(b)); res.end('ok'); }); });
    await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
    t.after(() => server.close());
    const child = await new Promise((done) => {
      import('node:child_process').then(({ execFile }) => execFile('node', [path.join(project, 'kit/factory/notify.mjs')], {
        env: { PATH: process.env.PATH, CHANNELS: 'Slack', GH_REPO: 'o/r', NUMBER: '7', TEXT: '**Card #7 is ready to merge.** Export\n\nDetails', SLACK_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/x` },
      }, (error, stdout) => done({ error, stdout })));
    });
    assert.equal(child.error, null);
    assert.match(child.stdout, /Sent to slack/);
    assert.deepEqual(seen, [{ text: 'Card #7 is ready to merge. Export\n<https://github.com/o/r/issues/7|Open on GitHub>' }]);
    assert.equal(spawnSync('node', [path.join(project, 'kit/factory/notify.mjs')], { env: { PATH: process.env.PATH, CHANNELS: 'slack' } }).status, 1);
  });
});

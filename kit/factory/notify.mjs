// Sends an alert to Slack, Telegram or WhatsApp too. Runs in .github/workflows/alert.yml. Email needs nothing here:
// GitHub already mails you when you are mentioned.
// Only one line and a link leave GitHub. The spec, the note and the code stay where your access rules apply.
import { fail, main } from './lib.mjs';

/** The first line of the alert as plain text. WhatsApp refuses line breaks and long runs of spaces in a value. */
export function headline(text) {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`\u200b]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export const CHANNELS = {
  slack: {
    needs: ['SLACK_WEBHOOK_URL'],
    request: (env, { line, url }) => [env.SLACK_WEBHOOK_URL, {
      text: `${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n<${url}|Open on GitHub>`,
    }],
  },
  telegram: {
    needs: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'],
    request: (env, { line, url }) => [`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      chat_id: env.TELEGRAM_CHAT_ID, text: `${line}\n${url}`, link_preview_options: { is_disabled: true },
    }],
  },
  whatsapp: {
    // The official Cloud API. Outside a 24-hour window it only delivers a template that Meta has approved.
    needs: ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TO'],
    request: (env, { line, url }) => [`https://graph.facebook.com/v25.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      messaging_product: 'whatsapp', recipient_type: 'individual', to: env.WHATSAPP_TO, type: 'template',
      template: {
        name: 'factory_alert', language: { code: env.WHATSAPP_LANGUAGE || 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: line }, { type: 'text', text: url }] }],
      },
    }, { authorization: `Bearer ${env.WHATSAPP_TOKEN}` }],
  },
};

/** Every channel gets its try. Returns the problems, which never contain an address, because those hold secrets. */
export async function notify(names, message, env, post = fetch) {
  const problems = await Promise.all(names.map(async (name) => {
    const channel = CHANNELS[name];
    if (!channel) return `${name}: unknown. Use ${Object.keys(CHANNELS).join(', ')}.`;
    const missing = channel.needs.filter((key) => !env[key]);
    if (missing.length) return `${name}: add ${missing.join(' and ')} to the "alerts" environment.`;
    const [url, body, headers = {}] = channel.request(env, message);
    try {
      const r = await post(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
      if (r.ok) return null;
      const answer = await r.text();
      return `${name}: refused with status ${r.status}. ${channel.needs.reduce((t, key) => t.replaceAll(env[key], '***'), answer).slice(0, 300)}`;
    } catch (error) {
      return `${name}: no connection (${error.name}).`;
    }
  }));
  return problems.filter(Boolean);
}

await main(import.meta.url, async () => {
  const { env } = process;
  const names = (env.CHANNELS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!names.length) fail('Set the repository variable ALERT_CHANNELS, for example to "telegram".');
  const problems = await notify(names, { line: headline(env.TEXT ?? ''), url: `https://github.com/${env.GH_REPO}/issues/${Number(env.NUMBER)}` }, env);
  if (problems.length) fail(problems.join('\n'));
  console.log(`✔ Sent to ${names.join(', ')}.`);
});

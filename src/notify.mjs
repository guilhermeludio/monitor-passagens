// Envio das mensagens. Usa o que estiver configurado nos Secrets do GitHub:
//  - ntfy (notificação no celular):     NTFY_TOPIC (opcional NTFY_SERVER, padrão https://ntfy.sh)
//  - WhatsApp oficial (Meta Cloud API): WHATSAPP_TOKEN + WHATSAPP_PHONE_ID + WHATSAPP_TO
//      (opcionais: WHATSAPP_TEMPLATE, padrão "alerta_passagem"; WHATSAPP_LANG, padrão "pt_BR")
//  - WhatsApp via CallMeBot:            CALLMEBOT_PHONE + CALLMEBOT_APIKEY
//  - Telegram:                          TELEGRAM_TOKEN + TELEGRAM_CHAT_ID
// Manda em todos os que estiverem configurados.

const MAX_WPP = 1200; // mensagens grandes são quebradas em partes

function splitMessage(text, max) {
  if (text.length <= max) return [text];
  const parts = [];
  let cur = '';
  for (const block of text.split('\n\n')) {
    if ((cur + '\n\n' + block).length > max && cur) { parts.push(cur); cur = block; }
    else cur = cur ? `${cur}\n\n${block}` : block;
  }
  if (cur) parts.push(cur);
  return parts.flatMap((p) => (p.length > max ? p.match(new RegExp(`[\\s\\S]{1,${max}}`, 'g')) : [p]));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendCallMeBot(text, { phone, apikey }, fetchImpl) {
  for (const part of splitMessage(text, MAX_WPP)) {
    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(part)}&apikey=${encodeURIComponent(apikey)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    const body = await res.text();
    if (!res.ok || /error|invalid|not\s+valid|apikey is not/i.test(body.slice(0, 500))) {
      throw new Error(`CallMeBot respondeu ${res.status}: ${body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
    }
    await sleep(3000); // o CallMeBot pede um intervalo entre mensagens
  }
}

async function sendTelegram(text, { token, chatId }, fetchImpl) {
  for (const part of splitMessage(text, 3500)) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: part.replace(/\*/g, ''), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(30_000),
    });
    const d = await res.json().catch(() => ({}));
    if (!d.ok) throw new Error(`Telegram: ${d.description || res.status}`);
  }
}

/**
 * O modelo da Meta não aceita quebra de linha nem mais de 4 espaços seguidos no texto da variável.
 * Transforma a mensagem em uma linha só: linhas viram " · " e blocos viram " | ".
 */
export function flatten(text) {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.split('\n').map((l) => l.trim().replace(/^•\s*/, '')).filter(Boolean).join(' · '))
    .filter((b) => b && !/^Confira no Google Flights/.test(b))
    .join(' | ')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

const META_MAX = 850; // o corpo do modelo tem limite de 1024 caracteres, contando o texto fixo

async function sendMeta(text, { token, phoneId, to, template, lang, version }, fetchImpl) {
  const parts = splitMessage(flatten(text), META_MAX - 10).map((p) => flatten(p));
  for (let i = 0; i < parts.length; i++) {
    const body = parts.length > 1 ? `(${i + 1}/${parts.length}) ${parts[i]}` : parts[i];
    const res = await fetchImpl(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: to.replace(/[^\d]/g, ''),
        type: 'template',
        template: { name: template, language: { code: lang }, components: [{ type: 'body', parameters: [{ type: 'text', text: body }] }] },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.error) {
      const e = d.error || {};
      throw new Error(`Meta ${res.status}: ${e.message || 'erro'}${e.error_data?.details ? ` (${e.error_data.details})` : ''}${e.code ? ` [código ${e.code}]` : ''}`);
    }
  }
}

const NTFY_MAX = 3800; // o ntfy aceita até 4096 bytes no texto; acima disso vira anexo

// Publica no formato JSON do ntfy (aceita acentos e emojis no título).
async function sendNtfy(text, { server, topic, token }, meta, fetchImpl) {
  const parts = splitMessage(text.replace(/\*/g, ''), NTFY_MAX);
  for (let i = 0; i < parts.length; i++) {
    const body = {
      topic,
      title: `${meta.title || 'Monitor de passagens'}${parts.length > 1 ? ` (${i + 1}/${parts.length})` : ''}`,
      message: parts[i],
      priority: meta.priority || 3,
      tags: (meta.tags || 'airplane').split(','),
    };
    if (meta.click) body.click = meta.click;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(server.replace(/\/$/, '') + '/', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      throw new Error(`ntfy respondeu ${res.status}: ${b.slice(0, 200)}`);
    }
  }
}

export function channels(env = process.env) {
  const list = [];
  if (env.NTFY_TOPIC) {
    const cfg = { server: env.NTFY_SERVER || 'https://ntfy.sh', topic: env.NTFY_TOPIC, token: env.NTFY_TOKEN };
    list.push({ name: 'ntfy', send: (t, f, meta) => sendNtfy(t, cfg, meta, f) });
  }
  if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID && env.WHATSAPP_TO) {
    const cfg = { token: env.WHATSAPP_TOKEN, phoneId: env.WHATSAPP_PHONE_ID, to: env.WHATSAPP_TO, template: env.WHATSAPP_TEMPLATE || 'alerta_passagem', lang: env.WHATSAPP_LANG || 'pt_BR', version: env.WHATSAPP_API_VERSION || 'v25.0' };
    list.push({ name: 'WhatsApp (Meta)', send: (t, f) => sendMeta(t, cfg, f) });
  }
  if (env.CALLMEBOT_PHONE && env.CALLMEBOT_APIKEY) list.push({ name: 'WhatsApp (CallMeBot)', send: (t, f) => sendCallMeBot(t, { phone: env.CALLMEBOT_PHONE, apikey: env.CALLMEBOT_APIKEY }, f) });
  if (env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT_ID) list.push({ name: 'Telegram', send: (t, f) => sendTelegram(t, { token: env.TELEGRAM_TOKEN, chatId: env.TELEGRAM_CHAT_ID }, f) });
  return list;
}

/**
 * Manda em todos os canais configurados. Devolve quais funcionaram.
 * meta (opcional, usado pelo ntfy): { title, priority 1-5, tags, click }
 */
export async function notify(text, { env = process.env, fetchImpl = fetch, log = console.log, meta = {} } = {}) {
  const list = channels(env);
  if (!list.length) { log('⚠ Nenhum canal de mensagem configurado (veja o README). Mensagem:\n' + text); return []; }
  const ok = [];
  for (const c of list) {
    try { await c.send(text, fetchImpl, meta); ok.push(c.name); log(`✔ Mensagem enviada pelo ${c.name}`); }
    catch (e) { log(`✖ Falha no ${c.name}: ${e.message}`); }
  }
  return ok;
}

export { splitMessage };

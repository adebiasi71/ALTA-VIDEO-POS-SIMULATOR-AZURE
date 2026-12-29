import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const root = import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname);
if (existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));

const env = (k, d = '') => (process.env[k] || d).trim();
const KEYS = ['ALTA_POST_URL', 'ALTA_TOKEN', 'ALTA_POS_ID'];
const missing = KEYS.filter((k) => !env(k));
const demo = missing.length === KEYS.length;
if (!demo && missing.length) {
  console.error(`Incomplete configuration, missing: ${missing.join(', ')}`);
  process.exit(1);
}

const currency = env('CURRENCY', 'USD');
const registerId = env('ALTA_POS_ID', 'demo-register');
// Made-up names or numbers: they are sent to Alta Video.
const cashiers = env('CASHIERS', 'Anna, Marco, Sofia').split(',').map((c) => c.trim()).filter(Boolean);
const port = Number(env('PORT', '3000'));
// Azure App Service sets WEBSITE_SITE_NAME, and PORT to the port it forwards to.
const onAzure = Boolean(env('WEBSITE_SITE_NAME'));
// Added to the time of every line sent to Alta Video, in milliseconds.
const timeOffset = Number(env('TIME_OFFSET_MS', '0'));
if (!Number.isInteger(timeOffset) || Math.abs(timeOffset) > 60_000) {
  console.error('TIME_OFFSET_MS must be a whole number from -60000 to 60000');
  process.exit(1);
}
const catalog = JSON.parse(readFileSync(path.join(root, 'catalog.json'), 'utf8'));
const endpoint = demo ? null : checkedUrl(env('ALTA_POST_URL'));

// Tolerates a missing https:// or a trailing slash, and explains anything it cannot use.
function checkedUrl(raw) {
  const stop = (why) => {
    console.error(`Problem with ALTA_POST_URL in .env: ${why}`);
    console.error('Expected something like https://mycompany.eu1.alta.avigilon.com/api/v1/public/pos/<id>/http');
    process.exit(1);
  };
  if (/[<>\s]/.test(raw)) stop('it contains spaces or < > characters. Paste only the address itself.');
  if (/^wss?:/i.test(raw)) stop('this is the WEBSOCKET ADDRESS. Use the HTTP POST URL instead.');
  if (raw.startsWith('/')) stop('the server name is missing. Put https://<your Alta Video address> in front of it.');
  const u = URL.parse(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!u) stop('it is not a valid web address.');
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) stop('it must start with https://');
  u.pathname = u.pathname.replace(/\/+$/, '');
  if (u.pathname === '/') stop('it has only the server name. Copy the complete HTTP POST URL, including the part after .com');
  if (!/^\/api\/v1\/public\/pos\/[^/]+\/http$/.test(u.pathname)) {
    console.warn('Note: ALTA_POST_URL does not end in /api/v1/public/pos/<id>/http as in the Alta documentation. Trying it anyway.');
  }
  return u.href;
}

// Result of the most recent contact with Alta Video (sale or keepalive).
let link = { state: demo ? 'demo' : 'connecting', detail: '' };

async function sendToAlta(payload) {
  if (demo) return { ok: true, demo: true };
  let result;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env('ALTA_TOKEN')}` },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const text = (await res.text()).slice(0, 300);
    result = res.ok ? { ok: true, status: res.status }
      : { ok: false, status: res.status, error: `Alta Video answered ${res.status}${text ? `: ${text}` : ''}` };
  } catch (e) {
    result = { ok: false, error: e.name === 'TimeoutError'
      ? 'Alta Video did not answer in time. It may still have received this, so check before sending it again.'
      : `Could not reach Alta Video (${e.cause?.code || e.name})` };
  }
  link = result.ok ? { state: 'connected', detail: '' } : { state: 'error', detail: result.error };
  if (!result.ok) console.error(result.error);
  return result;
}

// Meant to keep the register online in Alta Video. Alta's example uses increasing numbers as ids and suggests
// every 30 seconds; more often leaves room for a late or lost one.
const KEEPALIVE_MS = 10_000;
const keepalive = () => sendToAlta({ type: 'keepalive', id: String(Date.now()), register_id: registerId });

const DISCOUNTS = [0, 5, 10, 20, 50];
const PAYMENTS = ['Cash', 'Card'];
const TITLES = { sale: 'SALE', void: 'VOID SALE', refund: 'REFUND', nosale: 'NO SALE', hold: 'HOLD', resume: 'RESUME' };
// Alta documents a limit of 5000 characters per upload.
const MAX_PAYLOAD = 5000;

class BadRequest extends Error {}

// Seconds since 2026-01-01, so numbers stay unique when the server restarts.
let lastReceipt = 0;
function nextReceipt() {
  lastReceipt = Math.max(lastReceipt + 1, Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000));
  return String(lastReceipt).padStart(8, '0');
}

function readLines(list = []) {
  if (!Array.isArray(list)) throw new BadRequest('Invalid item list');
  return list.map((line) => {
    const item = catalog.find((i) => i.id === line?.itemId);
    if (!item) throw new BadRequest('Unknown item');
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > 99) throw new BadRequest('Quantity must be from 1 to 99');
    return { text: `${line.qty} x ${item.name}`, cents: Math.round(item.price * 100) * line.qty };
  });
}

// Turns a till action into text lines. Alta has no fields for receipts, voids or refunds, so the
// wording carries the meaning. Values are always positive, as in Alta's own example.
//
// Items are sent as they are clicked: 'item' opens a receipt or adds to one, 'voidline' removes from it.
// 'sale', 'void' and 'refund' then close that receipt without repeating its items. Only the refund of
// an earlier sale (originalReceipt) has no open receipt, so that one lists its items.
// 'hold' parks the open receipt and 'resume' continues it.
//
// The cashier is on every line that starts a receipt or changes its outcome, so that searching for
// a name in Alta Video finds that person's voids and refunds.
function buildTransaction(input) {
  const { action, cashier, discount = 0, payment, receipt: open, originalReceipt } = input ?? {};
  if (![...Object.keys(TITLES), 'item', 'voidline'].includes(action)) throw new BadRequest('Unknown action');
  if (!cashiers.includes(cashier)) throw new BadRequest('Unknown cashier');
  const by = ` - Cashier ${cashier}`;
  for (const n of [open, originalReceipt]) {
    if (n !== undefined && !(typeof n === 'string' && /^\d{8,10}$/.test(n))) throw new BadRequest('Invalid receipt number');
  }
  if (action === 'nosale') {
    const receipt = nextReceipt();
    return { action, receipt, totalCents: 0, lines: [{ text: `NO SALE #${receipt} - drawer opened${by}` }] };
  }

  const items = readLines(input.lines);
  const subtotal = items.reduce((sum, l) => sum + l.cents, 0);
  const pastRefund = action === 'refund' && originalReceipt !== undefined;
  if (!open && action !== 'item' && !pastRefund) throw new BadRequest('No open receipt');
  if (!items.length && action !== 'void') throw new BadRequest('The basket is empty');
  const receipt = open ?? nextReceipt();

  if (action === 'item') {
    return { action, receipt, totalCents: subtotal, lines: open ? items : [{ text: `RECEIPT #${receipt}${by}` }, ...items] };
  }
  if (action === 'voidline') {
    return { action, receipt, totalCents: subtotal, lines: items.map((l) => ({ ...l, text: `VOID LINE ${l.text}${by}` })) };
  }

  if (action === 'hold' || action === 'resume') {
    return { action, receipt, totalCents: subtotal, lines: [{ text: `${TITLES[action]} #${receipt}${by}` }] };
  }

  if (!DISCOUNTS.includes(discount)) throw new BadRequest('Unknown discount');
  if (action !== 'void' && !PAYMENTS.includes(payment)) throw new BadRequest('Unknown payment type');
  const discountCents = Math.round(subtotal * discount / 100);
  const totalCents = subtotal - discountCents;
  const lines = [{ text: `${TITLES[action]} #${receipt}${by}` }];
  if (action === 'refund') lines.push({ text: pastRefund ? `Original receipt #${originalReceipt}` : 'NO RECEIPT' });
  if (pastRefund) lines.push(...items);
  if (discountCents) lines.push({ text: `DISCOUNT ${discount}%`, cents: discountCents });
  lines.push({ text: { sale: 'TOTAL', void: 'VOIDED TOTAL', refund: 'REFUND TOTAL' }[action], cents: totalCents });
  if (action !== 'void') lines.push({ text: `${action === 'refund' ? 'Refunded to' : 'Paid by'} ${payment}`, cents: totalCents });
  return { action, receipt, totalCents, lines };
}

function toPayload({ lines }) {
  const now = Date.now() + timeOffset;
  const payload = {
    type: 'data',
    id: randomUUID(),
    register_id: registerId,
    // One millisecond apart, so the lines keep their order.
    messages: lines.map((l, i) => ({
      msg_id: randomUUID(),
      timestamp: now + i,
      data: l.text,
      value: l.cents === undefined ? null : (l.cents / 100).toFixed(2),
      currency: l.cents === undefined ? null : currency,
    })),
  };
  if (JSON.stringify(payload).length > MAX_PAYLOAD) throw new BadRequest('Too many lines for one Alta Video message. Split the basket.');
  return payload;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return json(res, 200, { catalog, currency, registerId, link, discounts: DISCOUNTS, payments: PAYMENTS, cashiers, timeOffset });
    }
    if (req.method === 'POST' && url.pathname === '/api/transaction') {
      // Requiring JSON stops other websites from posting sales through the user's browser.
      if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON required' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 10_000) return json(res, 413, { error: 'Too large' });
      }
      let input;
      try { input = JSON.parse(body); } catch { return json(res, 400, { error: 'Invalid JSON' }); }
      const transaction = buildTransaction(input);
      const payload = toPayload(transaction);
      const result = await sendToAlta(payload);
      const { action, receipt, totalCents } = transaction;
      return json(res, result.ok ? 200 : 502, { ...result, action, receipt, totalCents, payload, link });
    }
    if (req.method === 'GET') {
      const pub = path.join(root, 'public');
      const file = path.join(pub, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname));
      if (file.startsWith(pub + path.sep) && existsSync(file) && TYPES[path.extname(file)]) {
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] });
        return res.end(await readFile(file));
      }
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof BadRequest) return json(res, 400, { error: e.message });
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error' });
  }
});

// Anyone who can open this page can send transactions. On a computer it is local only; on Azure it is public.
server.listen(port, onAzure ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(onAzure ? `POS dashboard running on Azure, port ${server.address().port}` : `POS dashboard: http://localhost:${server.address().port}`);
  console.log(demo ? 'DEMO MODE: nothing is sent to Alta Video. Fill in .env to connect.' : `Sending to ${new URL(endpoint).host} as register "${registerId}"`);
});
if (!demo) {
  keepalive();
  setInterval(keepalive, KEEPALIVE_MS);
}

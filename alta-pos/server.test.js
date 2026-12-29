import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// Starts a fake Alta Video and the real server pointed at it. Nothing leaves this computer.
async function start(t, extra = {}) {
  const seen = []; const alta = { status: 202, seen };
  const fake = http.createServer(async (q, r) => {
    let b = ''; for await (const c of q) b += c;
    seen.push({ url: q.url, auth: q.headers.authorization, body: JSON.parse(b) }); r.writeHead(alta.status).end();
  });
  const altaPort = await listen(fake); t.after(() => fake.close());
  const tmp = http.createServer(); const port = await listen(tmp); await new Promise((r) => tmp.close(r));
  const p = spawn(process.execPath, [fileURLToPath(new URL('./server.js', import.meta.url))], { env: {
    ...process.env, PORT: port, CURRENCY: 'EUR', ALTA_TOKEN: 's3cret', ALTA_POS_ID: 'reg-1', CASHIERS: 'Anna, Marco',
    WEBSITE_SITE_NAME: '', TIME_OFFSET_MS: '', ...extra,
    ALTA_POST_URL: `http://127.0.0.1:${altaPort}/api/v1/public/pos/hook/http`,
  } });
  t.after(() => p.kill());
  await new Promise((resolve, reject) => {
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    p.stdout.once('data', resolve);
    p.once('exit', (code) => reject(new Error(`server.js stopped with code ${code}: ${err}`)));
  });
  const post = (body, type = 'application/json') => fetch(`http://127.0.0.1:${port}/api/transaction`, {
    method: 'POST', headers: { 'Content-Type': type }, body: typeof body === 'string' ? body : JSON.stringify({ cashier: 'Anna', ...body }),
  });
  const sales = () => seen.filter((s) => s.body.type === 'data');
  // Posts an action and returns the lines Alta received, with receipt numbers replaced by #N.
  const lines = async (body) => {
    const res = await post(body); assert.equal(res.status, 200, await res.clone().text());
    return sales().at(-1).body.messages.map((m) => [m.data.replace(/#\d+/g, '#N'), m.value, m.currency]);
  };
  return { alta, post, sales, lines, url: `http://127.0.0.1:${port}` };
}

const coffee = [{ itemId: 'coffee', qty: 1 }];
const basket = [{ itemId: 'coffee', qty: 2 }, { itemId: 'cookie', qty: 1 }];
const R = '31104000';

test('sends each item at once, then closes the receipt without repeating items', async (t) => {
  const { alta, post, sales, lines } = await start(t);
  const res = await post({ action: 'item', lines: coffee });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('s3cret'));
  const { receipt } = JSON.parse(text);
  const [s] = sales();
  assert.deepEqual(s.body.messages.map((m) => [m.data, m.value, m.currency]), [[`RECEIPT #${receipt} - Cashier Anna`, null, null], ['1 x Coffee', '2.50', 'EUR']]);
  assert.equal(s.url, '/api/v1/public/pos/hook/http');
  assert.equal(s.auth, 'Bearer s3cret');
  assert.equal(s.body.register_id, 'reg-1');
  assert.ok(alta.seen.some((x) => x.body.type === 'keepalive' && x.body.register_id === 'reg-1' && /^\d+$/.test(x.body.id)));
  const times = s.body.messages.map((m) => m.timestamp);
  assert.ok(Math.abs(Date.now() - times[0]) < 5000);
  assert.ok(times[1] > times[0]);

  assert.deepEqual(await lines({ action: 'item', receipt, lines: coffee }), [['1 x Coffee', '2.50', 'EUR']]);
  assert.deepEqual(await lines({ action: 'voidline', receipt, lines: coffee }), [['VOID LINE 1 x Coffee - Cashier Anna', '2.50', 'EUR']]);
  assert.deepEqual(await lines({ action: 'sale', receipt, lines: basket, discount: 10, payment: 'Card' }), [
    ['SALE #N - Cashier Anna', null, null], ['DISCOUNT 10%', '0.65', 'EUR'], ['TOTAL', '5.85', 'EUR'], ['Paid by Card', '5.85', 'EUR'],
  ]);
  assert.equal(sales().at(-1).body.messages[0].data, `SALE #${receipt} - Cashier Anna`);
  assert.notEqual((await (await post({ action: 'item', lines: coffee })).json()).receipt, receipt);
});

test('sends voids, refunds and no sale', async (t) => {
  const { lines } = await start(t);
  assert.deepEqual(await lines({ action: 'void', receipt: R, lines: coffee }), [['VOID SALE #N - Cashier Anna', null, null], ['VOIDED TOTAL', '2.50', 'EUR']]);
  assert.deepEqual(await lines({ action: 'void', receipt: R, lines: [] }), [['VOID SALE #N - Cashier Anna', null, null], ['VOIDED TOTAL', '0.00', 'EUR']]);
  assert.deepEqual(await lines({ action: 'refund', receipt: R, lines: coffee, payment: 'Cash' }), [
    ['REFUND #N - Cashier Anna', null, null], ['NO RECEIPT', null, null], ['REFUND TOTAL', '2.50', 'EUR'], ['Refunded to Cash', '2.50', 'EUR'],
  ]);
  assert.deepEqual(await lines({ action: 'refund', originalReceipt: R, lines: coffee, payment: 'Card' }), [
    ['REFUND #N - Cashier Anna', null, null], ['Original receipt #N', null, null], ['1 x Coffee', '2.50', 'EUR'],
    ['REFUND TOTAL', '2.50', 'EUR'], ['Refunded to Card', '2.50', 'EUR'],
  ]);
  assert.deepEqual(await lines({ action: 'hold', receipt: R, lines: coffee }), [['HOLD #N - Cashier Anna', null, null]]);
  assert.deepEqual(await lines({ action: 'resume', receipt: R, lines: coffee, cashier: 'Marco' }), [['RESUME #N - Cashier Marco', null, null]]);
  assert.deepEqual(await lines({ action: 'nosale' }), [['NO SALE #N - drawer opened - Cashier Anna', null, null]]);
});

test('reports Alta errors and rejects bad input without sending it', async (t) => {
  const { alta, post, sales } = await start(t);
  const sale = { action: 'sale', receipt: R, lines: basket, payment: 'Cash' };
  alta.status = 401;
  assert.equal((await post(sale)).status, 502);
  alta.status = 202;
  const before = sales().length;
  for (const bad of [
    'not json', 'null', { action: 'nope' }, { action: 'toString' }, { ...sale, lines: [] }, { ...sale, lines: 'x' },
    { ...sale, receipt: undefined }, { ...sale, receipt: 'abc' }, { ...sale, receipt: 31104000 }, { action: 'voidline', lines: coffee },
    { ...sale, lines: [{ itemId: 'nope', qty: 1 }] }, { ...sale, lines: [{ itemId: 'tea', qty: 0 }] },
    { ...sale, lines: [{ itemId: 'tea', qty: 1.5 }] }, { ...sale, discount: 99 }, { ...sale, cashier: 'Eve' }, { ...sale, cashier: undefined }, { action: 'hold', lines: coffee }, { ...sale, payment: 'IOU' },
    { ...sale, action: 'refund', originalReceipt: 'abc' }, { ...sale, action: 'item', lines: Array(60).fill({ itemId: 'tea', qty: 1 }) },
  ]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post(sale, 'text/plain')).status, 415);
  assert.equal(sales().length, before);
});

test('runs on Azure', async (t) => {
  const { url, post, sales } = await start(t, { WEBSITE_SITE_NAME: 'my-app' });
  for (const path of ['/', '/api/state', '/img/logo.svg']) assert.equal((await fetch(url + path)).status, 200);
  assert.equal((await post({ action: 'item', lines: coffee })).status, 200);
  assert.equal(sales().length, 1);
});

test('TIME_OFFSET_MS shifts the time of each line', async (t) => {
  const { post, sales } = await start(t, { TIME_OFFSET_MS: '30000' });
  const before = Date.now();
  assert.equal((await post({ action: 'item', lines: coffee })).status, 200);
  const [a, b] = sales()[0].body.messages.map((m) => m.timestamp);
  assert.ok(a >= before + 30000 && a <= Date.now() + 30000);
  assert.equal(b, a + 1);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { validateCheckout, verifiedPayment, paidStatus, customerNo } from './core.mjs';
import { createHandler, digiRequest, handleTelegramCommand, processDueAutoRetries, reconcilePending, resetBalanceCache, setCachedBalance, syncCatalogAndNotify } from './app.mjs';
import { checkGames, checkReady, checkReport, checkRequest, checkResult, cleanNickname } from './check.mjs';

// Port 0 membuat OS memilih port kosong yang dijamin tidak bentrok di CI maupun lokal.
const portAman = () => 0;

const env = { MIDTRANS_SERVER_KEY: 'sandbox-secret', DIGIFLAZZ_USERNAME: 'buyer', DIGIFLAZZ_API_KEY: 'api-secret', MIDTRANS_ENV: 'sandbox', DIGIFLAZZ_TESTING: 'true', CHECKOUT_ENABLED: 'true', DATABASE_URL: 'test', SUPABASE_URL: 'https://sample.supabase.co', SUPABASE_ANON_KEY: 'public-key' };
const ownerId = '22222222-2222-4222-8222-222222222222';
const authHeaders = { authorization: 'Bearer buyer-token' };
const withAuth = next => async (url, options) => url === 'https://sample.supabase.co/auth/v1/user'
  ? { ok: true, status: 200, json: async () => ({ id: ownerId, email_confirmed_at: '2026-01-01T00:00:00Z' }) }
  : next(url, options);

test('Otomax nickname check builds GET requests and parses only matching pending/success/failure replies', () => {
  const expected = { refId: 'ref-fixed', customerNo: '12345100', sku: 'mlcek' };
  assert.deepEqual(checkResult('Request mlcek ke 12345100 segera diproses Saldo=95', expected), { status: 'pending' });
  assert.deepEqual(checkResult('TRX mlcek.12345100 BERHASIL, HRG:5 SN:Player. SISA SALDO:95', expected), { status: 'success', nickname: 'Player', region: '' });
  assert.deepEqual(checkResult('TRX mlcek.12345100 BERHASIL, HRG:5 SN:User ID 73815589 Zone 2031 / Username Purbaya Sadewa. RI. SISA SALDO:95', expected), { status: 'success', nickname: 'Purbaya Sadewa. RI', region: '' });
  assert.equal(cleanNickname('User ID 73815589 Zone 2031 / Username Purbaya Sadewa. RI'), 'Purbaya Sadewa. RI');
  assert.equal(cleanNickname('Nickname: ProPlayer.'), 'ProPlayer');
  assert.deepEqual(checkResult('TRX mlcek.12345100 GAGAL, ID salah. SISA SALDO:100', expected), { status: 'failed' });
  assert.equal(checkResult('TRX mlcek.999 BERHASIL, HRG:5 SN:Player. SISA SALDO:95', expected), null);
  const request = checkRequest(checkEnv, checkGames['MOBILE LEGENDS'], { userId: '12345', zoneId: '100' }, { customer_format: 'ml_concat' }, 5, expected.refId);
  const url = new URL(request.url);
  assert.equal(url.origin + url.pathname, 'https://api.digiflazz.com/v1/buyer/otomax/transaction');
  assert.equal(request.options.method, 'GET');
  assert.deepEqual(Object.fromEntries(url.searchParams), { id: 'otomax-id', pin: '1234', user: 'otomax-user', pass: 'otomax-pass', kodeproduk: 'mlcek', tujuan: '12345100', idtrx: expected.refId, hargamax: '5', testing: 'true' });
  assert.equal(request.expected.refId, expected.refId);
  assert.equal(checkReady({ ...checkEnv, DIGIFLAZZ_TESTING: 'false' }), true);
  const productionCheck = checkRequest({ ...checkEnv, DIGIFLAZZ_TESTING: 'true', DIGIFLAZZ_OTOMAX_TESTING: 'false' }, checkGames['MOBILE LEGENDS'], { userId: '12345', zoneId: '100' }, { customer_format: 'ml_concat' }, 5, expected.refId);
  assert.equal(new URL(productionCheck.url).searchParams.has('testing'), false);
});

test('checkReport parses Otomax callback query params strictly by check SKU and statuscode', () => {
  const refId = '44444444-4444-4444-8444-444444444444';
  assert.deepEqual(checkReport(new URLSearchParams({
    clientid: refId, kp: 'MLCEK', msisdn: '12345100', statuscode: '1', sn: 'Player.',
  })), { refId, sku: 'mlcek', customerNo: '12345100', status: 'success', nickname: 'Player' });
  assert.deepEqual(checkReport(new URLSearchParams({
    clientid: refId, kp: 'mlcek', msisdn: '738155892031', statuscode: '1', sn: 'User ID 73815589 Zone 2031 / Username Purbaya Sadewa. RI',
  })), { refId, sku: 'mlcek', customerNo: '738155892031', status: 'success', nickname: 'Purbaya Sadewa. RI' });
  assert.deepEqual(checkReport({
    clientid: refId, kp: 'pre34729032', msisdn: '98765', statuscode: '1', sn: '',
    msg: 'TRX pre34729032.98765 BERHASIL, HRG:5 SN:FF Hero. SISA SALDO:95',
  }), { refId, sku: 'pre34729032', customerNo: '98765', status: 'success', nickname: 'FF Hero' });
  assert.deepEqual(checkReport({
    clientid: refId, kp: 'mlcek', msisdn: '12345100', statuscode: '2', sn: '',
  }), { refId, sku: 'mlcek', customerNo: '12345100', status: 'failed', nickname: '' });
  assert.equal(checkReport({ clientid: refId, kp: 'ml10', msisdn: '12345100', statuscode: '1', sn: 'Player' }), null);
  assert.equal(checkReport({ clientid: refId, kp: 'mlcek', msisdn: '12345100', statuscode: '1', sn: '', msg: 'invalid' }), null);
  assert.equal(checkReport({ clientid: refId, kp: 'mlcek', msisdn: '12345100', statuscode: '9', sn: 'Player' }), null);
});

test('checkout validates identifiers and rejects non-scalar/oversized input', () => {
  assert.deepEqual(validateCheckout({ productId: 'ml-1', userId: '12345', zoneId: '1234' }), { productId: 'ml-1', userId: '12345', zoneId: '1234', paymentMethod: undefined });
  assert.deepEqual(validateCheckout({ productId: 'ff-1', userId: '12345' }), { productId: 'ff-1', userId: '12345', zoneId: '', paymentMethod: undefined });
  assert.deepEqual(validateCheckout({ productId: 'val5', userId: 'NamaAnda#1234' }), { productId: 'val5', userId: 'NamaAnda#1234', zoneId: '', paymentMethod: undefined });
  assert.deepEqual(validateCheckout({ productId: 'gi60', userId: '800123456', zoneId: 'os_asia' }), { productId: 'gi60', userId: '800123456', zoneId: 'os_asia', paymentMethod: undefined });
  assert.deepEqual(validateCheckout({ productId: 'ml-1', userId: '12345', zoneId: '1234', paymentMethod: 'qris' }), { productId: 'ml-1', userId: '12345', zoneId: '1234', paymentMethod: 'qris' });
  for (const body of [{ productId: 'x', userId: {}, zoneId: '1' }, { productId: 'x', userId: '123', zoneId: 'a b' }, { productId: 'x', userId: '1'.repeat(65), zoneId: '1' }, { productId: 'x/../', userId: '1', zoneId: '1' }, { productId: 'x', userId: '123', zoneId: '' }, { productId: 'x', userId: '123', paymentMethod: 'QRIS' }, { productId: 'x', userId: '123', paymentMethod: 'x'.repeat(25) }, { productId: 'x', userId: '123', paymentMethod: 7 }]) assert.throws(() => validateCheckout(body));
});

test('customer number follows the destination format of the product', () => {
  assert.equal(customerNo('ml_concat', { userId: '123', zoneId: '100' }), '123100');
  assert.equal(customerNo('plain', { userId: '123', zoneId: '' }), '123');
  assert.throws(() => customerNo('ml_concat', { userId: '123', zoneId: '' }), /belum didukung/);
  assert.throws(() => customerNo('voucher', { userId: '123', zoneId: '100' }), /belum didukung/);
  assert.equal(customerNo('uid_server', { userId: '800123456', zoneId: 'os_asia' }), '800123456|os_asia');
  assert.throws(() => customerNo('uid_server', { userId: '800123456', zoneId: '' }), /Server wajib/);
  assert.equal(customerNo('riot', { userId: 'NamaAnda#1234', zoneId: '' }), 'NamaAnda#1234');
});

test('paid predicate requires success code, terminal status, accepted fraud, and amount', () => {
  assert.equal(paidStatus({ status_code: '200', transaction_status: 'settlement', gross_amount: '25000.00' }), true);
  assert.equal(paidStatus({ status_code: 200, transaction_status: 'capture', fraud_status: 'accept', gross_amount: '25000.00' }), true);
  assert.equal(paidStatus({ status_code: '201', transaction_status: 'settlement', gross_amount: '25000.00' }), false);
  assert.equal(paidStatus({ status_code: '200', transaction_status: 'capture', fraud_status: 'challenge', gross_amount: '25000.00' }), false);
  assert.equal(paidStatus({ status_code: '200', transaction_status: 'pending', gross_amount: '25000.00' }), false);
  assert.equal(paidStatus({ status_code: '200', transaction_status: 'settlement', gross_amount: '25000' }), false);
});

test('signed settlement validates amount and rejects forged capture', () => {
  const n = { order_id: '11111111-1111-4111-8111-111111111111', status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
  n.signature_key = createHash('sha512').update(n.order_id + n.status_code + n.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
  assert.equal(verifiedPayment(n, env.MIDTRANS_SERVER_KEY), true);
  assert.equal(verifiedPayment({ ...n, gross_amount: '1.00' }, env.MIDTRANS_SERVER_KEY), false);
  assert.equal(verifiedPayment({ ...n, transaction_status: 'capture', fraud_status: 'challenge' }, env.MIDTRANS_SERVER_KEY), false);
  assert.equal(verifiedPayment({ ...n, status_code: '201' }, env.MIDTRANS_SERVER_KEY), false);
});

test('Digiflazz request uses development testing flag and stable ref_id', () => {
  const row = { id: '11111111-1111-4111-8111-111111111111', digi_sku: 'TEST', customer_no: '123100', price: 25000 };
  const request = digiRequest(row, env);
  assert.equal(request.username, 'buyer');
  assert.equal(request.ref_id, row.id);
  assert.equal(request.testing, true);
  assert.equal(request.sign, createHash('md5').update('buyerapi-secret' + row.id).digest('hex'));
  assert.equal(digiRequest(row, { ...env, DIGIFLAZZ_TESTING: 'false' }).testing, undefined);
});

test('checkout stays disabled without explicit operator flag', async () => {
  let calls = 0;
  const handler = createHandler({ pool: { query() { calls++; throw Error('db touched'); } }, fetchImpl: withAuth(() => { calls++; throw Error('external touched'); }), env: { ...env, CHECKOUT_ENABLED: 'false' } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '123', zoneId: '100' }) });
    assert.equal(response.status, 503);
    assert.equal(calls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('forged notification never touches database or Digi', async () => {
  let called = 0;
  const handler = createHandler({ pool: { query() { called++; throw Error('db touched'); } }, fetchImpl() { called++; throw Error('digi touched'); }, env });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order_id: '1', transaction_status: 'settlement', signature_key: 'forged' }) });
    assert.equal(response.status, 401);
    assert.equal(called, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('sandbox payment cannot trigger live Digiflazz', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const n = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
  n.signature_key = createHash('sha512').update(id + n.status_code + n.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
  let called = 0;
  const handler = createHandler({ pool: { query() { called++; throw Error('db touched'); } }, fetchImpl() { called++; throw Error('api touched'); }, env: { ...env, DIGIFLAZZ_TESTING: 'false' } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(n) });
    assert.equal(res.status, 503);
    assert.equal(called, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('notifikasi kedaluwarsa menutup pesanan dan tetap dijawab 200', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'pending', calls = 0;
  const pool = { async query(sql) {
    if (sql.includes("status = 'payment_failed'")) { status = 'payment_failed'; return { rows: [{ voucher_code: null }] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: async () => { calls++; throw Error('api touched'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notice = { order_id: id, status_code: '202', gross_amount: '25000.00', transaction_status: 'expire' };
    notice.signature_key = createHash('sha512').update(id + notice.status_code + notice.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/webhooks/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    assert.equal(res.status, 200);
    assert.equal(status, 'payment_failed');
    assert.equal(calls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('notifikasi lunas untuk pesanan tak dikenal dijawab 200 tanpa pengiriman', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'") || sql.includes("SET status = 'manual_review'") || sql.includes('paid_at IS NOT NULL')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: async () => { throw Error('api touched'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notice = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
    notice.signature_key = createHash('sha512').update(id + notice.status_code + notice.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/webhooks/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).applied, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('notifikasi sah dengan nominal yang tidak dapat diterapkan memicu alert', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'") || sql.includes("SET status = 'manual_review'") || sql.includes('paid_at IS NOT NULL')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: async () => { throw Error('api touched'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notice = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
    notice.signature_key = createHash('sha512').update(id + notice.status_code + notice.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/webhooks/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).applied, false);
    assert.ok(logs.some(line => line.includes('[alert][pembayaran]')), 'alert pembayaran harus tercatat');
  } finally {
    console.error = originalError;
    await new Promise(resolve => server.close(resolve));
  }
});

test('invalid checkout returns useful 400 JSON without touching DB', async () => {
  let calls = 0;
  const server = createServer(createHandler({ pool: { query() { calls++; throw Error('db touched'); } }, env, fetchImpl: withAuth(() => { throw Error('unexpected external request'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'x', userId: {}, zoneId: '1' }) });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /tidak valid/i);
    assert.equal(calls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('checkout uses server price and returns the invoice payment contract', async () => {
  let amount, inserts = 0, chargeUrl = '', stored, chargeBody;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) { inserts++; assert.equal(params[3], 25000); return { rows: [] }; }
    if (sql.startsWith('UPDATE orders SET payment_channel')) { stored = params; return { rows: [] }; }
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url, options) => {
    chargeUrl = url;
    chargeBody = JSON.parse(options.body);
    amount = chargeBody.transaction_details.gross_amount;
    return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', price: 1 }) });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['orderId', 'paymentChannel', 'paymentDetail', 'paymentExpiresAt']);
    assert.equal(body.paymentChannel, 'qris');
    assert.deepEqual(body.paymentDetail, { qrUrl: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' });
    assert.equal(body.paymentExpiresAt, new Date('2026-10-15T12:35:07+07:00').toISOString());
    assert.equal(chargeUrl, 'https://api.sandbox.midtrans.com/v2/charge');
    assert.equal(inserts, 1);
    assert.equal(amount, 25000);
    assert.equal(chargeBody.qris.acquirer, 'airpay shopee');
    assert.equal(stored[1], 'qris');
    assert.equal(stored[3].toISOString(), new Date('2026-10-15T12:35:07+07:00').toISOString());
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('QRIS memakai acquirer cadangan saat kanal pertama menolak', async () => {
  const acquirers = [];
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
    if (sql.startsWith('UPDATE orders SET payment_channel')) return { rows: [] };
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url, options) => {
    assert.equal(url, 'https://api.sandbox.midtrans.com/v2/charge');
    const body = JSON.parse(options.body);
    acquirers.push(body.qris.acquirer);
    if (acquirers.length === 1) return { ok: false, status: 406, json: async () => ({ status_message: 'Payment channel is not available' }) };
    return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 201);
    assert.deepEqual(acquirers, ['airpay shopee', 'gopay']);
    assert.deepEqual((await response.json()).paymentDetail, { qrUrl: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('status pull capture tanpa fraud accept tidak memicu pengiriman', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let paidUpdates = 0, failedUpdates = 0;
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'")) { paidUpdates++; return { rows: [] }; }
    if (sql.includes("SET status = 'manual_review'")) return { rows: [] };
    if (sql.includes('paid_at IS NOT NULL')) return { rows: status === 'pending' ? [] : [{ id }] };
    if (sql.includes("status = 'payment_failed'")) { failedUpdates++; return { rows: [] }; }
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status: 'pending', price: 25000 }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({
    status_code: '200', order_id: id, gross_amount: '25000.00', transaction_status: 'capture', fraud_status: 'challenge',
  }) });
  const order = await reconcilePending(pool, fetchImpl, env, { id, status: 'pending', price: 25000 });
  assert.equal(order.status, 'pending');
  assert.equal(paidUpdates, 0);
  assert.equal(failedUpdates, 0);
});

test('status pull settlement memulihkan pesanan manual review yang tagihannya sempat tak jelas', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'manual_review';
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'")) { status = 'payment_paid'; return { rows: [{ id, price: 25000 }] }; }
    if (sql.includes("SET status = 'manual_review'")) return { rows: [] };
    if (sql.includes('paid_at IS NOT NULL')) return { rows: status === 'pending' ? [] : [{ id }] };
    if (sql.includes('digiflazz_claimed_at = now()')) { status = 'fulfillment_pending'; return { rows: [{ id, digi_sku: 'ml10', customer_no: '123100', price: 25000 }] }; }
    if (sql.includes('SET status = $2')) { status = 'fulfilled'; return { rows: [] }; }
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status, price: 25000 }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ status_code: '200', order_id: id, gross_amount: '25000.00', transaction_status: 'settlement' }) });
  const order = await reconcilePending(pool, fetchImpl, env, { id, status: 'manual_review', price: 25000, paidAt: null });
  assert.equal(order.status, 'fulfilled');
  assert.equal(status, 'fulfilled');
});

test('picked payment method charges that channel through Core API and unknown ones are rejected', async () => {
  let chargeBody = 'not-called';
  let stored = 'not-called';
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 120000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
    if (sql.startsWith('UPDATE orders SET payment_channel')) { stored = params; return { rows: [] }; }
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url, options) => {
    chargeBody = JSON.parse(options.body);
    assert.equal(url, 'https://api.sandbox.midtrans.com/v2/charge');
    if (chargeBody.payment_type === 'qris') return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
    if (chargeBody.payment_type === 'gopay') return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code-v2', url: 'https://api.sandbox.midtrans.com/v4/qris/gopay/x/qr-code' }, { name: 'deeplink-redirect', url: 'https://gopay.co.id/app/merchanttransfer?tref=x' }] }) };
    return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-16 12:15:57', va_numbers: [{ bank: 'bca', va_number: '8830038369608185' }] }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'bca_va' }) });
    assert.equal(ok.status, 201);
    assert.equal(chargeBody.payment_type, 'bank_transfer');
    assert.equal(chargeBody.bank, 'bca');
    assert.equal(chargeBody.transaction_details.gross_amount, 120000);
    assert.deepEqual(chargeBody.custom_expiry, { expiry_duration: 30, unit: 'minute' });
    assert.match(chargeBody.transaction_details.order_id, /^[0-9a-f-]{36}$/);
    assert.equal(stored[1], 'bca_va');
    assert.deepEqual(stored[2], { bank: 'bca', vaNumber: '8830038369608185' });
    assert.deepEqual((await ok.json()).paymentDetail, { bank: 'bca', vaNumber: '8830038369608185' });
    const wallet = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'qris' }) });
    assert.equal(wallet.status, 201);
    assert.equal(chargeBody.payment_type, 'qris');
    assert.deepEqual((await wallet.json()).paymentDetail, { qrUrl: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' });
    assert.equal(stored[1], 'qris');
    const walletApp = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'gopay_app' }) });
    assert.equal(walletApp.status, 201);
    assert.equal(chargeBody.payment_type, 'gopay');
    assert.match(chargeBody.gopay.callback_url, /^http:\/\/localhost:5173\/struk\/[0-9a-f-]{36}$/);
    assert.equal(stored[1], 'gopay_app');
    assert.deepEqual(stored[2], { deeplink: 'https://gopay.co.id/app/merchanttransfer?tref=x' });
    assert.deepEqual((await walletApp.json()).paymentDetail, { deeplink: 'https://gopay.co.id/app/merchanttransfer?tref=x' });
    const bad = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'bitcoin' }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /tidak dikenal/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('voucher: potongan dihitung server, kuota habis dan syarat minimum ditolak', async () => {
  const charged = [];
  let orderParams, redemptions = 0, myUses = 0, myBuys = 0, lockedUses = 0;
  const voucher = { code: 'TEMAN1K', label: 'Teman dekat', kind: 'fixed', value: 1000, min_order: 10000, max_discount: null, quota: 50, used: 0, per_user: 1, new_buyers_only: true, active: true, ends_at: null };
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT code, label, kind')) return { rows: [voucher] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM voucher_redemptions')) return { rows: [{ count: myUses }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM orders')) return { rows: [{ count: myBuys }] };
    if (sql.startsWith('UPDATE vouchers SET used = used + 1')) return { rows: [{ used: voucher.used + 1 }] };
    if (sql.startsWith('INSERT INTO voucher_redemptions')) { redemptions++; return { rows: [] }; }
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) { orderParams = params; return { rows: [] }; }
    if (sql.startsWith('UPDATE orders SET payment_channel')) return { rows: [] };
    if (sql.startsWith('UPDATE orders SET status')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  // Transaksi voucher memakai klien khusus; nilai lockedUses mensimulasikan pemakaian yang terlihat oleh kunci baris.
  pool.connect = async () => ({
    async query(sql, params) {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) return { rows: [] };
      if (sql.startsWith('SELECT code, quota, used, per_user, new_buyers_only')) return { rows: [voucher] };
      if (sql.startsWith('SELECT count(*)::int AS count FROM voucher_redemptions')) return { rows: [{ count: lockedUses }] };
      return pool.query(sql, params);
    },
    release() {}
  });
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url, options) => {
    charged.push(JSON.parse(options.body).transaction_details.gross_amount);
    return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const checkout = (extra) => fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', ...extra }) });
    const response = await checkout({ voucherCode: 'teman1k' });
    assert.equal(response.status, 201);
    assert.equal(orderParams[3], 24000);
    assert.equal(orderParams[9], 1000);
    assert.equal(orderParams[10], 'TEMAN1K');
    assert.deepEqual(charged, [24000]);
    assert.equal(redemptions, 1);
    voucher.min_order = 30000;
    assert.equal((await checkout({ voucherCode: 'TEMAN1K' })).status, 400);
    voucher.min_order = 10000;
    voucher.quota = 1;
    voucher.used = 1;
    const habis = await checkout({ voucherCode: 'TEMAN1K' });
    assert.equal(habis.status, 400);
    assert.match(JSON.stringify(await habis.json()), /Kuota voucher sudah habis/);
    voucher.used = 0;
    myUses = 1;
    assert.equal((await checkout({ voucherCode: 'TEMAN1K' })).status, 400);
    myUses = 0;
    myBuys = 1;
    assert.equal((await checkout({ voucherCode: 'TEMAN1K' })).status, 400);
    myBuys = 0;
    lockedUses = 1; // checkout paralel: pratinjau lolos, kunci baris melihat pemakaian lain.
    const balapan = await checkout({ voucherCode: 'TEMAN1K' });
    assert.equal(balapan.status, 409);
    assert.match(JSON.stringify(await balapan.json()), /tidak dapat dipakai lagi/);
    assert.equal(charged.length, 1);
    assert.equal(redemptions, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('VA checkout is refused below the flat-fee minimum', async () => {
  let charged = false;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => { charged = true; return { ok: true, status: 200, json: async () => ({}) } }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'bca_va' }) });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /mulai Rp 100\.000/);
    assert.equal(charged, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a rejected charge closes the pending order instead of leaving it dangling', async () => {
  const updates = [];
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 120000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
    if (sql.startsWith('UPDATE orders SET status')) { updates.push(params); return { rows: [] }; }
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => { const err = Error('Payment channel is not activated'); err.upstreamStatus = 402; throw err; }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'bca_va' }) });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /belum dapat dibuat/);
    assert.equal(updates.length, 1);
    assert.match(updates[0][0], /^[0-9a-f-]{36}$/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('charge ambigu setelah fallback tidak menutup pesanan', async () => {
  let attempts = 0, manualUpdates = 0, failedUpdates = 0;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
    if (sql.includes("status = 'manual_review'")) { manualUpdates++; return { rows: [] }; }
    if (sql.includes("status = 'payment_failed'")) { failedUpdates++; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => {
    attempts++;
    if (attempts === 1) throw Error('timeout tanpa respons');
    const duplicate = Error('order_id sudah dipakai');
    duplicate.upstreamStatus = 406;
    throw duplicate;
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.manualReview, true);
    assert.equal(body.paymentDetail, null);
    assert.equal(manualUpdates, 1);
    assert.equal(failedUpdates, 0);
    assert.equal(attempts, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('charge sukses tanpa detail masuk manual review, bukan gagal senyap', async () => {
  let manualUpdates = 0, failedUpdates = 0;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
    if (sql.includes("status = 'manual_review'")) { manualUpdates++; return { rows: [] }; }
    if (sql.includes("status = 'payment_failed'")) { failedUpdates++; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07' }) })) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.manualReview, true);
    assert.equal(body.paymentDetail, null);
    assert.equal(manualUpdates, 1);
    assert.equal(failedUpdates, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('plain format checkout sends the user id alone as customer number', async () => {
  let customer, zone;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ff12', name: 'Free Fire 12 Diamond', price: 20000, digi_sku: 'FF12', customer_format: 'plain' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) { customer = params[5]; zone = params[7]; return { rows: [] }; }
    if (sql.startsWith('UPDATE orders SET payment_channel')) return { rows: [] };
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) })) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ff12', userId: '12345' }) });
    assert.equal(response.status, 201);
    assert.equal(customer, '12345');
    assert.equal(zone, '');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('public products and owned order expose only frontend contract fields', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT p.id, p.name, p.game')) { assert.match(sql, /JOIN supplier_products/); assert.match(sql, /s\.synced_at = \(SELECT max\(synced_at\)/); assert.match(sql, /s\.category <> ''/); return { rows: [{ id: 'ml10', name: '10 Diamonds', game: 'Mobile Legends', price: 25000, format: 'ml_concat', category: 'Games' }] }; }
    if (sql.startsWith('SELECT id, status, product_name')) { assert.match(sql, /WHERE owner_id = \$1 AND id = \$2/); return { rows: [{ id, status: 'pending', productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] }; }
    throw Error('unexpected SQL');
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(() => { throw Error('unexpected external request'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const products = await (await fetch(base + '/api/products')).json();
    assert.deepEqual(products, { products: [{ id: 'ml10', name: '10 Diamonds', game: 'Mobile Legends', price: 25000, format: 'ml_concat', category: 'Games', checkable: true }], checkoutAvailable: true, checkAvailable: false });
    const order = await (await fetch(base + '/api/orders/' + id, { headers: authHeaders })).json();
    assert.deepEqual(order, { order: { id, status: 'pending', productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' } });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('riwayat pesanan dipaginasi 5 per halaman dan filter status disaring di server', async () => {
  const seen = [];
  const pool = { async query(sql, params) {
    seen.push({ sql, params });
    if (sql.includes('count(*)')) return { rows: [{ total: 7 }] };
    return { rows: [] };
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth() })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(base + '/api/orders?status=active&page=2&q=dimana', { headers: authHeaders });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual({ total: payload.total, page: payload.page, pageSize: payload.pageSize }, { total: 7, page: 2, pageSize: 5 });
    const list = seen.find((entry) => entry.sql.includes('ORDER BY'));
    assert.match(list.sql, /LIMIT 5 OFFSET 5$/);
    assert.deepEqual(list.params.slice(1), [['pending', 'payment_paid', 'fulfillment_pending', 'manual_review'], '%dimana%']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('unduh QR hanya untuk pemilik dan hanya dari host Midtrans', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const seen = [];
  const pool = { async query(sql) {
    if (sql.startsWith("SELECT payment_detail->>'qrUrl'")) return { rows: [{ qrUrl: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] };
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url) => {
    seen.push(url);
    return { ok: true, status: 200, arrayBuffer: async () => png };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const anonymous = await fetch(base + `/api/orders/${id}/qr.png`);
    assert.equal(anonymous.status, 401);
    const ok = await fetch(base + `/api/orders/${id}/qr.png`, { headers: authHeaders });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.match(ok.headers.get('content-disposition'), /attachment; filename="melonbyte-qr-/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
    assert.deepEqual(seen, ['https://api.sandbox.midtrans.com/v2/qris/x/qr-code']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('unduh QR mengizinkan host merchants-app Midtrans dan menolak host asing', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  let qrUrl = 'https://merchants-app.sbx.midtrans.com/qr-code/123';
  const seen = [];
  const pool = { async query(sql) {
    if (sql.startsWith("SELECT payment_detail->>'qrUrl'")) return { rows: [{ qrUrl }] };
    throw Error('unexpected SQL');
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url) => {
    seen.push(url);
    return { ok: true, status: 200, arrayBuffer: async () => png };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const allowed = await fetch(base + `/api/orders/${id}/qr.png`, { headers: authHeaders });
    assert.equal(allowed.status, 200);
    assert.deepEqual(seen, ['https://merchants-app.sbx.midtrans.com/qr-code/123']);

    qrUrl = 'https://evil.example/qr-code/123';
    const rejected = await fetch(base + `/api/orders/${id}/qr.png`, { headers: authHeaders });
    assert.equal(rejected.status, 404);
    assert.equal(seen.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('alert operasional mengirim notifikasi Telegram bila token dan chat id diisi, atau dilewati bila kosong', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'") || sql.includes("SET status = 'manual_review'") || sql.includes('paid_at IS NOT NULL')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const body = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
  body.signature_key = createHash('sha512').update(id + body.status_code + body.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');

  let callsNoTg = 0;
  const noTg = createServer(createHandler({ pool, env, fetchImpl: async () => { callsNoTg++; return { ok: true, status: 200 }; } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => noTg.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${noTg.address().port}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    assert.equal(callsNoTg, 0);
  } finally { await new Promise(resolve => noTg.close(resolve)); }

  let sent;
  let markSent;
  const waitSent = new Promise(resolve => { markSent = resolve; });
  const withTg = createServer(createHandler({
    pool,
    env: { ...env, TELEGRAM_BOT_TOKEN: '12345:bot-secret', TELEGRAM_CHAT_ID: '-100999' },
    fetchImpl: async (url, options) => {
      sent = { url, body: JSON.parse(options.body) };
      markSent();
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => withTg.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${withTg.address().port}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    await waitSent;
    assert.equal(sent.url, 'https://api.telegram.org/bot12345%3Abot-secret/sendMessage');
    assert.equal(sent.body.chat_id, '-100999');
    assert.match(sent.body.text, /\[Melonbyte\] Pembayaran sah tidak dapat diterapkan/);
  } finally { await new Promise(resolve => withTg.close(resolve)); }
});

test('admin memakai harga modal tanpa margin, pembeli biasa tetap harga jual', async () => {
  let insertedPrice, charged;
  const row = { id: 'ml10', name: '10 Diamonds', game: 'Mobile Legends', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat', category: 'Games', admin_cost: 18000, admin: true };
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT p.id, p.name, p.game')) return { rows: [row] };
    if (sql.startsWith('SELECT id, name, price')) return { rows: [row] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) { insertedPrice = params[3]; return { rows: [] }; }
    if (sql.startsWith('UPDATE orders SET payment_channel')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async (url, options) => {
    charged = JSON.parse(options.body).transaction_details.gross_amount;
    return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const products = await (await fetch(base + '/api/products', { headers: authHeaders })).json();
    assert.equal(products.products[0].price, 18000);
    const userProducts = await (await fetch(base + '/api/products?harga=user', { headers: authHeaders })).json();
    assert.equal(userProducts.products[0].price, 25000);
    const response = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 201);
    assert.equal(insertedPrice, 18000);
    assert.equal(charged, 18000);
    // Mode tampilan user tidak boleh mengubah tagihan admin: server tetap memakai harga modal.
    const userResponse = await fetch(base + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', priceView: 'user' }) });
    assert.equal(userResponse.status, 201);
    assert.equal(insertedPrice, 18000);
    assert.equal(charged, 18000);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('pending Digi response stays pending and duplicate webhook never retries', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let claimed = false, status = 'pending', calls = 0;
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'")) { if (status === 'pending') status = 'payment_paid'; return { rows: [{ id, price: 25000 }] }; }
    if (sql.includes("SET status = 'manual_review'")) return { rows: [] };
    if (sql.includes('paid_at IS NOT NULL')) return { rows: status === 'pending' ? [] : [{ id }] };
    if (sql.includes('digiflazz_claimed_at = now()')) {
      if (claimed) return { rows: [] };
      claimed = true; status = 'fulfillment_pending';
      return { rows: [{ id, digi_sku: 'ml10', customer_no: '123100', price: 25000 }] };
    }
    if (sql.includes('SET status = $2')) { status = 'fulfillment_pending'; return { rows: [] }; }
    throw Error(`unexpected SQL: ${sql}`);
  } };
  const handler = createHandler({ pool, env, fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ data: { ref_id: id, buyer_sku_code: 'ml10', customer_no: '123100', status: 'Pending', rc: '03' } }) }; } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notice = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
    notice.signature_key = createHash('sha512').update(id + notice.status_code + notice.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const send = () => fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200);
    assert.equal(calls, 1);
    assert.equal(status, 'fulfillment_pending');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook Digiflazz hanya mengubah pesanan saat ref_id, SKU, dan tujuan cocok', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const secret = 'webhook-test-secret';
  let status = 'fulfillment_pending';
  const pool = { async query(sql, params) {
    if (sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    assert.match(sql, /WHERE id = \$1 AND digi_sku = \$5 AND customer_no = \$6/);
    if (params[0] !== id || params[4] !== 'ml10' || params[5] !== '123100') return { rows: [] };
    status = params[1];
    return { rows: [{ id, status }] };
  } };
  const server = createServer(createHandler({ pool, env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: secret }, fetchImpl: async () => { throw Error('unexpected external request'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const send = async (customerNo, sku = 'ml10') => {
      const raw = JSON.stringify({ data: { ref_id: id, buyer_sku_code: sku, customer_no: customerNo, status: 'Sukses', rc: '00', sn: 'Player' } });
      const signature = createHmac('sha1', secret).update(raw, 'utf8').digest('hex');
      return fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature': `sha1=${signature}` }, body: raw });
    };
    const wrongCustomer = await send('999900');
    assert.equal(wrongCustomer.status, 200);
    assert.deepEqual(await wrongCustomer.json(), { received: true, applied: false });
    const wrongSku = await send('123100', 'other-sku');
    assert.equal(wrongSku.status, 200);
    assert.deepEqual(await wrongSku.json(), { received: true, applied: false });
    assert.equal(status, 'fulfillment_pending');
    assert.equal((await send('123100')).status, 200);
    assert.equal(status, 'fulfilled');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook Digiflazz menyimpan nickname cek hanya untuk transaksi yang cocok', async () => {
  const refId = '44444444-4444-4444-8444-444444444444';
  const secret = 'webhook-test-secret';
  let log = { game: 'MOBILE LEGENDS', user_id: '30001', zone_id: '400', nickname: null, region: '', status: 'pending' };
  let cached;
  const pool = { async query(sql, params) {
    if (sql.startsWith('UPDATE account_check_logs')) {
      assert.deepEqual(params.slice(0, 4), [refId, 'mlcek', '30001400', 'success']);
      log = { ...log, status: params[3], nickname: params[4] };
      return { rows: [log] };
    }
    if (sql.startsWith('INSERT INTO account_checks')) { cached = params; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: secret }, fetchImpl: async () => { throw Error('unexpected external request'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const raw = JSON.stringify({ data: { ref_id: refId, buyer_sku_code: 'mlcek', customer_no: '30001400', status: 'Sukses', rc: '00', sn: 'Player' } });
    const signature = createHmac('sha1', secret).update(raw, 'utf8').digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature': `sha1=${signature}` }, body: raw });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, applied: true });
    assert.equal(log.status, 'success');
    assert.equal(log.nickname, 'Player');
    assert.deepEqual(cached, ['MOBILE LEGENDS', '30001', '400', 'Player', '']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('report callback Otomax memverifikasi token rahasia lalu memperbarui status dan cache nickname', async () => {
  const refId = '44444444-4444-4444-8444-444444444444';
  const secret = 'otomax-report-secret';
  let log = null;
  let cached = null;
  let dbCalls = 0;
  const pool = { async query(sql, params) {
    dbCalls++;
    if (sql.startsWith('UPDATE account_check_logs')) {
      assert.deepEqual(params.slice(0, 3), [refId, 'mlcek', '30001400']);
      if (!log || !['pending', 'unknown'].includes(log.status)) return { rows: [] };
      log = { ...log, status: params[3], nickname: params[3] === 'success' ? params[4] : log.nickname };
      return { rows: [log] };
    }
    if (sql.startsWith('INSERT INTO account_checks')) { cached = params; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };

  const unconfigured = createServer(createHandler({ pool, env: { ...env }, fetchImpl: async () => { throw Error('unexpected external request'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => unconfigured.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${unconfigured.address().port}/api/webhooks/otomax/${secret}?clientid=${refId}&kp=mlcek&msisdn=30001400&statuscode=1&sn=Player`);
    assert.equal(res.status, 503);
    assert.equal(dbCalls, 0);
  } finally { await new Promise(resolve => unconfigured.close(resolve)); }

  const server = createServer(createHandler({ pool, env: { ...env, DIGIFLAZZ_OTOMAX_REPORT_SECRET: secret }, fetchImpl: async () => { throw Error('unexpected external request'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/webhooks/otomax`;

    const wrongToken = await fetch(`${base}/wrong-secret?clientid=${refId}&kp=mlcek&msisdn=30001400&statuscode=1&sn=Player`);
    assert.equal(wrongToken.status, 401);
    assert.equal(dbCalls, 0);

    const ping = await fetch(`${base}/${secret}`);
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { received: true, applied: false });
    const badId = await fetch(`${base}/${secret}?clientid=not-a-uuid&kp=mlcek&msisdn=30001400&statuscode=1&sn=Player`);
    assert.equal(badId.status, 200);
    assert.deepEqual(await badId.json(), { received: true, applied: false });
    assert.equal(dbCalls, 0);

    log = { game: 'MOBILE LEGENDS', user_id: '30001', zone_id: '400', nickname: null, region: '', status: 'pending' };
    const successRes = await fetch(`${base}/${secret}?clientid=${refId}&kp=mlcek&msisdn=30001400&statuscode=1&sn=ProPlayer`);
    assert.equal(successRes.status, 200);
    assert.deepEqual(await successRes.json(), { received: true, applied: true });
    assert.equal(log.status, 'success');
    assert.equal(log.nickname, 'ProPlayer');
    assert.deepEqual(cached, ['MOBILE LEGENDS', '30001', '400', 'ProPlayer', '']);

    cached = null;
    log = { game: 'MOBILE LEGENDS', user_id: '30001', zone_id: '400', nickname: null, region: '', status: 'pending' };
    const failRes = await fetch(`${base}/${secret}?clientid=${refId}&kp=mlcek&msisdn=30001400&statuscode=2&sn=`);
    assert.equal(failRes.status, 200);
    assert.deepEqual(await failRes.json(), { received: true, applied: true });
    assert.equal(log.status, 'failed');
    assert.equal(cached, null);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('cek nickname menahan koneksi pending dan langsung mengembalikan hasil report callback Otomax', async () => {
  const secret = 'otomax-report-secret';
  let log = null;
  let providerCalls = 0;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: 0 }] };
    if (sql.startsWith('INSERT INTO account_check_logs')) {
      log = { id: 1, refId: params[4], game: params[1], user_id: params[2], zone_id: params[3], customer_no: params[5], buyer_sku_code: params[6], status: 'pending', nickname: null, region: '' };
      return { rows: [{ id: 1, refId: params[4] }] };
    }
    if (sql.startsWith("UPDATE account_check_logs SET status = 'pending'")) return { rows: [] };
    if (sql.startsWith('UPDATE account_check_logs SET status = $4')) {
      if (!log || log.refId !== params[0] || !['pending', 'unknown'].includes(log.status)) return { rows: [] };
      log = { ...log, status: params[3], nickname: params[3] === 'success' ? params[4] : log.nickname };
      return { rows: [log] };
    }
    if (sql.startsWith('INSERT INTO account_checks')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };

  let base = '';
  let pendingReport = null;
  const handler = createHandler({
    pool,
    env: { ...checkEnv, DIGIFLAZZ_OTOMAX_REPORT_SECRET: secret },
    checkReportWaitMs: 60,
    fetchImpl: withAuth(async url => {
      providerCalls++;
      const request = new URL(url);
      const refId = request.searchParams.get('idtrx');
      if (pendingReport) {
        const query = pendingReport;
        pendingReport = null;
        setTimeout(() => { void fetch(`${base}/api/webhooks/otomax/${secret}?clientid=${refId}&${query}`); }, 15);
      }
      return otomaxResponse(otomaxReply(request.searchParams.get('kodeproduk'), request.searchParams.get('tujuan'), 'pending'));
    }),
  });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    const checkCall = () => fetch(`${base}/api/check-account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }),
    });

    pendingReport = 'kp=mlcek&msisdn=12345100&statuscode=1&sn=InstantPlayer';
    const successRes = await checkCall();
    assert.equal(successRes.status, 200);
    const successPayload = await successRes.json();
    assert.equal(successPayload.check.nickname, 'InstantPlayer');
    assert.equal(successPayload.check.cached, false);
    assert.ok(successPayload.check.checkedAt);
    assert.equal(providerCalls, 1);

    log = null;
    pendingReport = 'kp=mlcek&msisdn=12345100&statuscode=2&sn=';
    const failRes = await checkCall();
    assert.equal(failRes.status, 200);
    assert.deepEqual(await failRes.json(), { check: { status: 'failed' } });
    assert.equal(providerCalls, 2);

    log = null;
    pendingReport = null;
    const timeoutRes = await checkCall();
    assert.equal(timeoutRes.status, 200);
    const timeoutPayload = await timeoutRes.json();
    assert.equal(timeoutPayload.check.status, 'pending');
    assert.ok(timeoutPayload.check.retryAfterSeconds >= 1 && timeoutPayload.check.retryAfterSeconds <= 60);
    assert.equal(providerCalls, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('duplicate paid notification claims exactly one Digi request', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'pending', calls = 0, claimed = false;
  const pool = { async query(sql) {
    if (sql.includes("SET status = 'payment_paid'")) { status = status === 'pending' ? 'payment_paid' : status; return { rows: status === 'payment_paid' ? [{ id, price: 25000 }] : [] }; }
    if (sql.includes("SET status = 'manual_review'")) return { rows: [] };
    if (sql.includes('paid_at IS NOT NULL')) return { rows: status === 'pending' ? [] : [{ id }] };
    if (sql.includes('digiflazz_claimed_at = now()')) {
      if (status !== 'payment_paid' || claimed) return { rows: [] };
      claimed = true; status = 'fulfillment_pending';
      return { rows: [{ id, digi_sku: 'ml10', customer_no: '12345678' }] };
    }
    if (sql.includes('SET status = $2')) { status = 'fulfilled'; return { rows: [] }; }
    throw Error(`unexpected SQL: ${sql}`);
  } };
  const handler = createHandler({ pool, env, fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ data: { ref_id: id, buyer_sku_code: 'ml10', customer_no: '12345678', status: 'Sukses', rc: '00' } }) }; } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notification = { order_id: id, status_code: '200', gross_amount: '25000.00', transaction_status: 'settlement' };
    notification.signature_key = createHash('sha512').update(id + notification.status_code + notification.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const url = `http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`;
    const send = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notification) });
    const results = await Promise.all([send(), send()]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    assert.equal(calls, 1);
    assert.equal(status, 'fulfilled');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

const supplierFixtures = [
  { buyer_sku_code: 'ml10', product_name: '10 Diamond', brand: 'MOBILE LEGENDS', type: 'Indonesia', category: 'Games', price: 3057, buyer_product_status: true, seller_product_status: true, stock: '10' },
  { buyer_sku_code: 'ff12', product_name: 'Free Fire 12 Diamond', brand: 'FREE FIRE', type: 'Umum', category: 'Games', price: 1605, buyer_product_status: true, seller_product_status: true, unlimited_stock: true },
  { buyer_sku_code: 'ax10', product_name: 'AXIS 10.000', brand: 'AXIS', type: 'Umum', category: 'Pulsa', price: 10000, buyer_product_status: true, seller_product_status: true, stock: '5' },
];
const supplierFetch = (catalog, onCall) => withAuth(async url => {
  if (url === 'https://api.digiflazz.com/v1/price-list') { if (onCall) onCall(); return { ok: true, json: async () => ({ data: catalog }) }; }
  throw Error('unexpected external request: ' + url);
});

test('empty public catalog never exposes supplier costs', async () => {
  let supplierCalls = 0;
  const pool = { async query(sql) { if (sql.startsWith('SELECT p.id, p.name, p.game')) { assert.match(sql, /JOIN supplier_products/); return { rows: [] }; } throw Error('unexpected SQL: ' + sql); } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async url => { supplierCalls++; throw Error('supplier touched: ' + url); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/products`)).json();
    assert.deepEqual(body, { products: [], checkoutAvailable: true, checkAvailable: false });
    assert.equal(supplierCalls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('sinkron katalog yang dibatasi Digiflazz memakai pesan tunggu, bukan error generik', async () => {
  let writes = 0;
  const pool = { query: (sql) => { if (!sql.startsWith('SELECT user_id FROM admin_users')) writes++; return Promise.resolve({ rows: sql.startsWith('SELECT user_id FROM admin_users') ? [{ user_id: ownerId }] : [] }); } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async url => {
    if (url === 'https://api.digiflazz.com/v1/price-list') return { ok: true, json: async () => ({ data: { rc: '83', message: 'limitasi pengecekan pricelist' } }) };
    throw Error('unexpected external request: ' + url);
  }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/supplier-products/sync`, { method: 'POST', headers: authHeaders });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /membatasi pemeriksaan katalog/);
    assert.equal(writes, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('supplier costs stay behind the admin role and the panel reads them from the database', async () => {
  const syncedAt = new Date();
  const mirror = [
    { sku: 'ml10', name: '10 Diamond', game: 'MOBILE LEGENDS', category: 'Games', variant: 'Indonesia', price: 3057, synced_at: syncedAt },
    { sku: 'ff12', name: 'Free Fire 12 Diamond', game: 'FREE FIRE', category: 'Games', variant: 'Umum', price: 1605, synced_at: syncedAt },
    { sku: 'ax10', name: 'AXIS 10.000', game: 'AXIS', category: 'Pulsa', variant: 'Umum', price: 10000, synced_at: syncedAt },
    { sku: 'stm50', name: 'Steam Wallet 50.000', game: 'STEAM', category: 'Voucher', variant: 'Umum', price: 50000, synced_at: syncedAt },
  ];
  let isAdmin = false, supplierCalls = 0;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: isAdmin ? [{ user_id: ownerId }] : [] };
    if (sql.startsWith('SELECT sku, name, game, category, variant, price, synced_at FROM supplier_products')) return { rows: mirror };
    if (sql.startsWith('SELECT id, name, game, price, enabled')) return { rows: [{ id: 'ml10', name: '10 Diamond', game: 'MOBILE LEGENDS', price: 22000, enabled: true, price_mode: 'manual' }, { id: 'done1', name: 'Produk lama', game: 'MOBILE LEGENDS', price: 5000, enabled: true, price_mode: 'auto' }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: supplierFetch(supplierFixtures, () => supplierCalls++) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(base + '/api/admin/supplier-products', { headers: authHeaders })).status, 403);
    assert.equal(supplierCalls, 0);
    isAdmin = true;
    const response = await fetch(base + '/api/admin/supplier-products', { headers: authHeaders });
    assert.equal(response.status, 200);
    const { products, catalogFetchedAt, catalogStale } = await response.json();
    assert.deepEqual(products, [
      { sku: 'ml10', name: '10 Diamond', game: 'MOBILE LEGENDS', category: 'Games', variant: 'Indonesia', cost: 3057, supported: true, price: 22000, enabled: true, priceMode: 'manual' },
      { sku: 'ff12', name: 'Free Fire 12 Diamond', game: 'FREE FIRE', category: 'Games', variant: 'Umum', cost: 1605, supported: true, price: null, enabled: false, priceMode: 'auto' },
      { sku: 'ax10', name: 'AXIS 10.000', game: 'AXIS', category: 'Pulsa', variant: 'Umum', cost: 10000, supported: true, price: null, enabled: false, priceMode: 'auto' },
      { sku: 'stm50', name: 'Steam Wallet 50.000', game: 'STEAM', category: 'Voucher', variant: 'Umum', cost: 50000, supported: true, price: null, enabled: false, priceMode: 'auto' },
    ]);
    // inti perubahan: membuka panel tidak menyentuh Digiflazz sama sekali.
    assert.equal(supplierCalls, 0);
    assert.equal(catalogFetchedAt, syncedAt.toISOString());
    assert.equal(catalogStale, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('sinkron katalog menyimpan hasil pull ke tabel supplier_products', async () => {
  const statements = [];
  let supplierCalls = 0;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: [{ user_id: ownerId }] };
    statements.push({ sql, params });
    if (sql.startsWith('INSERT INTO supplier_products') || sql.startsWith('DELETE FROM supplier_products')) return { rows: [] };
    if (sql.startsWith('SELECT p.id, p.price')) return { rows: [
      { id: 'ml10', price: 20000, category: 'Games', cost: 28343 },
      { id: 'ff12', price: 1800, category: 'Games', cost: 1605 },
    ] };
    if (sql.startsWith('UPDATE products SET price = $2')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: supplierFetch(supplierFixtures, () => supplierCalls++) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/supplier-products/sync`, { method: 'POST', headers: authHeaders });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.synced, 3);
    assert.ok(Number.isFinite(Date.parse(body.catalogFetchedAt)));
    assert.equal(supplierCalls, 1);
    const insert = statements.find(statement => statement.sql.startsWith('INSERT INTO supplier_products'));
    assert.match(insert.sql, /ON CONFLICT \(sku\) DO UPDATE/);
    assert.deepEqual(insert.params.slice(0, 7), [insert.params[0], 'ml10', '10 Diamond', 'MOBILE LEGENDS', 'Games', 'Indonesia', 3057]);
    assert.equal(insert.params.length, 1 + 3 * 6);
    const cleanup = statements.find(statement => statement.sql.startsWith('DELETE FROM supplier_products'));
    assert.deepEqual(cleanup.params, [insert.params[0]]);
    // ponytail: aturan harga berjalan sendiri pada setiap sinkron: biaya QRIS 0,7% ikut tertutup.
    // ff12 (modal 1605) sudah di 1800 = harga saran, jadi tidak ikut berubah.
    assert.equal(body.autoPriced, 1);
    assert.deepEqual(body.priceChanges, [
      { sku: 'ml10', from: 20000, to: 30600 },
    ]);
    const repriced = statements.filter(statement => statement.sql.startsWith('UPDATE products SET price = $2'));
    assert.deepEqual(repriced.map(statement => statement.params), [['ml10', 30600]]);
    const autoSelect = statements.find(statement => statement.sql.startsWith('SELECT p.id, p.price'));
    assert.match(autoSelect.sql, /WHERE p\.price_mode = 'auto'/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('admin reprice menghitung ulang harga otomatis sesuai mode biaya QRIS Midtrans atau Sumopod', async () => {
  let isAdmin = false;
  const rows = [
    { id: 'ml10', price: 30600, category: 'Games', cost: 28343 },
    { id: 'ff12', price: 1800, category: 'Games', cost: 1605 },
  ];
  const updates = [];
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: isAdmin ? [{ user_id: ownerId }] : [] };
    if (sql.startsWith('SELECT p.id, p.price')) return { rows };
    if (sql.startsWith('UPDATE products SET price = $2')) {
      updates.push(params);
      const target = rows.find(item => item.id === params[0]);
      if (target) target.price = params[1];
      return { rows: [] };
    }
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('unexpected external request'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/admin/products/reprice`;
    const post = body => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(body) });

    const forbidden = await post({ provider: 'sumopod' });
    assert.equal(forbidden.status, 403);

    isAdmin = true;
    const invalid = await post({ provider: 'lainnya' });
    assert.equal(invalid.status, 400);

    const sumoRes = await post({ provider: 'sumopod' });
    assert.equal(sumoRes.status, 200);
    assert.deepEqual(await sumoRes.json(), {
      provider: 'sumopod',
      autoPriced: 2,
      priceChanges: [
        { sku: 'ml10', from: 30600, to: 30900 },
        { sku: 'ff12', from: 1800, to: 2100 },
      ],
    });

    const midRes = await post({ provider: 'midtrans' });
    assert.equal(midRes.status, 200);
    assert.deepEqual(await midRes.json(), {
      provider: 'midtrans',
      autoPriced: 2,
      priceChanges: [
        { sku: 'ml10', from: 30900, to: 30600 },
        { sku: 'ff12', from: 2100, to: 1800 },
      ],
    });
    assert.deepEqual(updates, [['ml10', 30900], ['ff12', 2100], ['ml10', 30600], ['ff12', 1800]]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('admin pricing sets selling price, blocks unsupported formats and missing SKUs', async () => {
  let isAdmin = true, inserts = 0, supplierCalls = 0, last;
  const mirror = [
    { sku: 'ml10', name: '10 Diamond', game: 'MOBILE LEGENDS', category: 'Games', variant: 'Indonesia', price: 3057 },
    { sku: 'ff12', name: 'Free Fire 12 Diamond', game: 'FREE FIRE', category: 'Games', variant: 'Umum', price: 1605 },
    { sku: 'stm50', name: 'Steam Wallet 50.000', game: 'STEAM', category: 'Voucher', variant: 'Umum', price: 50000 },
    { sku: 'unk1', name: 'Produk Baru', game: 'BRAND BARU', category: 'Games', variant: 'Umum', price: 10000 },
  ];
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: isAdmin ? [{ user_id: ownerId }] : [] };
    if (sql.startsWith('SELECT name, game, category, variant, price FROM supplier_products')) return { rows: mirror.filter(row => row.sku === params[0]) };
    if (sql.startsWith('INSERT INTO products')) { inserts++; last = params; return { rows: [{ id: params[0], name: params[1], game: params[2], price: params[3], enabled: params[4], price_mode: params[6] }] }; }
    if (sql.startsWith('UPDATE products')) return { rows: [{ id: params[0], name: 'Produk lama', game: 'MOBILE LEGENDS', price: params[1], enabled: false, price_mode: params[2] }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: supplierFetch(supplierFixtures, () => supplierCalls++) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = (sku, payload) => fetch(`${base}/api/admin/products/${sku}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(payload) });
    assert.equal((await put('ml10', { price: 12.5, enabled: true })).status, 400);
    assert.equal(supplierCalls, 0);
    assert.equal((await put('unk1', { price: 55000, enabled: true })).status, 422);
    const ok = await put('ml10', { price: 22000, enabled: true });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).product, { sku: 'ml10', name: '10 Diamond', game: 'MOBILE LEGENDS', category: 'Games', variant: 'Indonesia', cost: 3057, supported: true, missing: false, price: 22000, enabled: true, priceMode: 'auto' });
    assert.equal(last[3], 22000);
    assert.equal(last[5], 'ml_concat');
    assert.equal(last[6], 'auto');
    assert.equal(supplierCalls, 0);
    const draft = await put('ff12', { price: 3000, enabled: false });
    assert.equal(draft.status, 200);
    assert.equal((await draft.json()).product.enabled, false);
    assert.equal(inserts, 2);
    const live = await put('ff12', { price: 3000, enabled: true });
    assert.equal(live.status, 200);
    assert.equal(last[5], 'plain');
    assert.deepEqual((await live.json()).product, { sku: 'ff12', name: 'Free Fire 12 Diamond', game: 'FREE FIRE', category: 'Games', variant: 'Umum', cost: 1605, supported: true, missing: false, price: 3000, enabled: true, priceMode: 'auto' });
    assert.equal(inserts, 3);
    assert.equal((await put('ghost', { price: 1000, enabled: true })).status, 409);
    const stale = await put('done1', { price: 4000, enabled: false });
    assert.equal(stale.status, 200);
    assert.deepEqual((await stale.json()).product, { sku: 'done1', name: 'Produk lama', game: 'MOBILE LEGENDS', category: null, variant: null, cost: null, supported: true, missing: true, price: 4000, enabled: false, priceMode: 'auto' });
    // ponytail: mode manual = admin kunci harga sendiri, sinkron berikutnya tidak boleh menimpanya.
    const manual = await put('ml10', { price: 22000, enabled: true, priceMode: 'manual' });
    assert.equal(manual.status, 200);
    assert.equal((await manual.json()).product.priceMode, 'manual');
    assert.equal(last[6], 'manual');
    assert.equal((await put('ml10', { price: 22000, enabled: true, priceMode: 'murah' })).status, 400);
    isAdmin = false;
    assert.equal((await put('ml10', { price: 22000, enabled: true })).status, 403);
    assert.equal(supplierCalls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('produk menandai dukungan pemeriksaan per brand dan Otomax check aktif hanya dengan kredensial lengkap', async () => {
  const rows = [
    { id: 'ml10', name: '10 Diamonds', game: 'MOBILE LEGENDS', price: 25000, format: 'ml_concat', category: 'Games' },
    { id: 'ff12', name: 'Free Fire 12 Diamond', game: 'FREE FIRE', price: 20000, format: 'plain', category: 'Games' },
    { id: 'ax10', name: 'AXIS 10.000', game: 'AXIS', price: 10000, format: 'plain', category: 'Pulsa' },
  ];
  const pool = { async query(sql) { if (sql.startsWith('SELECT p.id, p.name, p.game')) return { rows }; throw Error('unexpected SQL: ' + sql); } };
  const open = (serverEnv) => createServer(createHandler({ pool, env: serverEnv, fetchImpl: withAuth(() => { throw Error('unexpected external request'); }) })).listen(portAman(), '127.0.0.1');
  const first = open({ ...env, DIGIFLAZZ_OTOMAX_TESTING: 'true' });
  try {
    await new Promise(resolve => first.once('listening', resolve));
    const body = await (await fetch(`http://127.0.0.1:${first.address().port}/api/products`)).json();
    assert.deepEqual(body.products.map(product => product.checkable), [true, true, false]);
    assert.equal(body.checkAvailable, false);
  } finally { await new Promise(resolve => first.close(resolve)); }
  const second = open({ ...env, DIGIFLAZZ_OTOMAX_ID: 'otomax-id', DIGIFLAZZ_OTOMAX_PIN: '1234', DIGIFLAZZ_OTOMAX_USER: 'otomax-user', DIGIFLAZZ_OTOMAX_PASS: 'otomax-pass', DIGIFLAZZ_OTOMAX_TESTING: 'false' });
  try {
    await new Promise(resolve => second.once('listening', resolve));
    const body = await (await fetch(`http://127.0.0.1:${second.address().port}/api/products`)).json();
    assert.equal(body.checkAvailable, true);
  } finally { await new Promise(resolve => second.close(resolve)); }
});

const checkEnv = { ...env, DIGIFLAZZ_OTOMAX_TESTING: 'true', DIGIFLAZZ_OTOMAX_ID: 'otomax-id', DIGIFLAZZ_OTOMAX_PIN: '1234', DIGIFLAZZ_OTOMAX_USER: 'otomax-user', DIGIFLAZZ_OTOMAX_PASS: 'otomax-pass' };
const otomaxReply = (sku, customer, status = 'success', nickname = 'Player') => status === 'pending'
  ? `Request ${sku} ke ${customer} segera diproses Saldo=95`
  : status === 'failed'
    ? `TRX ${sku}.${customer} GAGAL, Nomor tujuan salah. SISA SALDO 95`
    : `TRX ${sku}.${customer} BERHASIL, HRG:5 SN:${nickname}. SISA SALDO:95`;
const otomaxResponse = (reply, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => reply });


test('pemeriksaan nickname memakai layanan sesuai brand produk, menyimpan hasil, dan mencatat panggilan provider', async () => {
  const statements = [];
  let provider = null;
  const pool = { async query(sql, params) {
    statements.push({ sql, params });
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: 0 }] };
    if (sql.startsWith('INSERT INTO account_check_logs')) return { rows: [{ id: 1, refId: params[4] }] };
    if (sql.startsWith('INSERT') || sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async (url, options) => {
    provider = { url, options };
    const request = new URL(url);
    return otomaxResponse(otomaxReply(request.searchParams.get('kodeproduk'), request.searchParams.get('tujuan'), 'success', 'Purbaya Sadewa. RI'));
  }) });

  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 200);
    const { check } = await response.json();
    assert.equal(check.nickname, 'Purbaya Sadewa. RI');
    assert.equal(check.region, '');
    assert.equal(check.cached, false);
    assert.equal(checkGames['MOBILE LEGENDS'].sku, 'mlcek');
    const otomaxRequest = new URL(provider.url);
    assert.equal(otomaxRequest.origin + otomaxRequest.pathname, 'https://api.digiflazz.com/v1/buyer/otomax/transaction');
    assert.equal(provider.options.method, 'GET');
    assert.deepEqual(Object.fromEntries(otomaxRequest.searchParams), { id: 'otomax-id', pin: '1234', user: 'otomax-user', pass: 'otomax-pass', kodeproduk: 'mlcek', tujuan: '12345100', idtrx: otomaxRequest.searchParams.get('idtrx'), hargamax: '5', testing: 'true' });
    assert.ok(otomaxRequest.searchParams.get('idtrx'));
    const saved = statements.find(item => item.sql.startsWith('INSERT INTO account_checks'));
    assert.match(saved.sql, /ON CONFLICT \(game, user_id, zone_id\) DO UPDATE SET nickname = EXCLUDED\.nickname/);
    assert.deepEqual(saved.params, ['MOBILE LEGENDS', '12345', '100', 'Purbaya Sadewa. RI', '']);
    assert.equal(statements.filter(item => item.sql.startsWith('INSERT INTO account_check_logs')).length, 1);
    assert.equal(statements.find(item => item.sql.startsWith('INSERT INTO account_check_logs')).params[0], ownerId);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('cache tetap gratis walau kuota provider habis; cache miss menghabiskan satu kuota', async () => {
  const checkedAt = new Date('2026-10-10T09:30:00Z');
  let cached = true;
  let usedCount = 10;
  let providerCalls = 0;
  const statements = [];
  const pool = { async query(sql, params) {
    statements.push(sql);
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: cached ? [{ nickname: 'Purbaya Sadewa. RI', region: 'ID', checked_at: checkedAt }] : [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: usedCount }] };
    if (sql.startsWith('INSERT INTO account_check_logs')) { usedCount++; return { rows: [{ id: 1, refId: params[4] }] }; }
    if (sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    if (sql.startsWith('INSERT INTO account_checks')) { cached = true; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async url => { providerCalls++; const request = new URL(url); return otomaxResponse(otomaxReply(request.searchParams.get('kodeproduk'), request.searchParams.get('tujuan'), 'success', 'New Player')); }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/check-account`;
    const call = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    const cachedResponse = await call();
    assert.equal(cachedResponse.status, 200);
    assert.equal((await cachedResponse.json()).check.cached, true);
    assert.match(statements.find(sql => sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')), /interval '7 days'/);
    assert.equal(providerCalls, 0);
    assert.equal(usedCount, 10);
    cached = false;
    const blockedResponse = await call();
    assert.equal(blockedResponse.status, 429);
    assert.equal(providerCalls, 0);
    usedCount = 9;
    const providerResponse = await call();
    assert.equal(providerResponse.status, 200);
    assert.equal((await providerResponse.json()).check.nickname, 'New Player');
    assert.equal(providerCalls, 1);
    assert.equal(usedCount, 10);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('brand Free Fire memakai layanan pemeriksaan Free Fire tanpa Zone ID; paksa melewati data tersimpan', async () => {
  const requests = [];
  const statements = [];
  const pool = { async query(sql, params) {
    statements.push(sql);
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ff12', game: 'FREE FIRE', customer_format: 'plain' }] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'pre34729032', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: 3 }] };
    if (sql.startsWith('INSERT INTO account_check_logs')) return { rows: [{ id: 1, refId: params[4] }] };
    if (sql.startsWith('INSERT') || sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async url => {
    const request = new URL(url);
    requests.push(request);
    return otomaxResponse(otomaxReply(request.searchParams.get('kodeproduk'), request.searchParams.get('tujuan'), 'success', 'FreeFire Player'));
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ff12', userId: '456', force: true }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).check.nickname, 'FreeFire Player');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].searchParams.get('kodeproduk'), 'pre34729032');
    assert.equal(requests[0].searchParams.get('tujuan'), '456');
    assert.equal(requests[0].searchParams.get('hargamax'), '5');
    assert.ok(requests[0].searchParams.get('idtrx'));
    assert.ok(statements.every(sql => !sql.startsWith('SELECT nickname')));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('polling status-only membaca hasil pending dan sukses tanpa request Digiflazz', async () => {
  let log = { id: 1, refId: '44444444-4444-4444-8444-444444444444', status: 'pending', nickname: null, region: '', retryAfterSeconds: 54 };
  let providerCalls = 0;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [log] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async () => { providerCalls++; throw Error('unexpected provider call'); }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/check-account`;
    const call = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '30001', zoneId: '400', statusOnly: true }) });
    const pending = await call();
    assert.deepEqual((await pending.json()).check, { status: 'pending', retryAfterSeconds: 54 });
    log = { ...log, status: 'success', nickname: 'Player', retryAfterSeconds: 0 };
    const done = await call();
    assert.equal((await done.json()).check.nickname, 'Player');
    assert.equal(providerCalls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('cek nickname pending memakai ulang ref_id setelah jeda dan tidak membuat transaksi baru', async () => {
  let pending = null;
  let retryAfterSeconds = 0;
  let inserts = 0;
  const requests = [];
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: pending ? [{ id: 1, refId: pending.refId, retryAfterSeconds }] : [] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: inserts }] };
    if (sql.startsWith('INSERT INTO account_check_logs')) {
      inserts++;
      pending = { refId: params[4] };
      retryAfterSeconds = 60;
      return { rows: [{ id: 1, refId: pending.refId }] };
    }
    if (sql.startsWith('UPDATE account_check_logs SET retry_at')) {
      retryAfterSeconds = 60;
      return { rows: [{ id: 1, refId: pending.refId }] };
    }
    if (sql.startsWith("UPDATE account_check_logs SET status = 'pending'")) { retryAfterSeconds = 60; return { rows: [] }; }
    if (sql.startsWith("UPDATE account_check_logs SET status = 'success'")) { pending = null; return { rows: [] }; }
    if (sql.startsWith('INSERT INTO account_checks')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async url => {
    const request = new URL(url);
    requests.push(request);
    const reply = requests.length === 1 ? otomaxReply('mlcek', '30001400', 'pending') : otomaxReply('mlcek', '30001400', 'success');
    return otomaxResponse(reply);
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/check-account`;
    const call = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '30001', zoneId: '400' }) });
    const first = await call();
    assert.deepEqual((await first.json()).check, { status: 'pending', retryAfterSeconds: 60 });
    assert.equal(requests.length, 1);
    retryAfterSeconds = 40;
    const early = await call();
    assert.deepEqual((await early.json()).check, { status: 'pending', retryAfterSeconds: 40 });
    assert.equal(requests.length, 1);
    retryAfterSeconds = 0;
    const checked = await call();
    assert.equal((await checked.json()).check.nickname, 'Player');
    assert.equal(requests.length, 2);
    assert.equal(inserts, 1);
    assert.equal(requests[0].ref_id, requests[1].ref_id);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('kuota harian habis ditolak sebelum provider dipanggil', async () => {
  let providerCalls = 0;
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: 10 }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async () => { providerCalls++; return { ok: true, json: async () => ({}) }; }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 429);
    assert.match((await response.json()).error, /Batas pemeriksaan nickname harian/);
    assert.equal(providerCalls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('ID tidak ketemu dan provider mati tidak disimpan ke cache', async () => {
  let savedChecks = 0;
  let mode = 'missing';
  const diagnostics = [];
  const originalError = console.error;
  console.error = (...args) => diagnostics.push(args.join(' '));
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] };
    if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] };
    if (sql.startsWith('SELECT sku, price FROM supplier_products')) return { rows: [{ sku: 'mlcek', price: 5 }] };
    if (sql.startsWith('SELECT count(*)::int AS count FROM account_check_logs')) return { rows: [{ count: 1 }] };
    if (sql.startsWith('INSERT INTO account_checks')) { savedChecks++; return { rows: [] }; }
    if (sql.startsWith('INSERT INTO account_check_logs')) return { rows: [{ id: 1, refId: params[4] }] };
    if (sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(async () => mode === 'missing'
    ? otomaxResponse('Account not found')
    : otomaxResponse('Provider unavailable', 500)) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/check-account`;
    const call = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '999', zoneId: '1' }) });
    const missing = await call();
    assert.equal(missing.status, 502);
    assert.match((await missing.json()).error, /Digiflazz belum memberi nickname/);
    mode = 'down';
    const down = await call();
    assert.equal(down.status, 502);
    assert.match((await down.json()).error, /tidak tersedia/);
    assert.equal(savedChecks, 0);
    assert.ok(diagnostics.some(line => line.includes('Otomax response not verified: http=200')));
    assert.ok(diagnostics.some(line => line.includes('Otomax rejected request: http=500')));
    assert.ok(diagnostics.every(line => !line.includes('999') && !line.includes('Account not found')));
  } finally {
    console.error = originalError;
    await new Promise(resolve => server.close(resolve));
  }
});

test('brand tanpa layanan pemeriksaan ditolak dengan pesan jelas (422)', async () => {
  const pool = { async query(sql) { if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ax10', game: 'AXIS', customer_format: 'plain' }] }; throw Error('unexpected SQL: ' + sql); } };
  const handler = createHandler({ pool, env: checkEnv, fetchImpl: withAuth(() => { throw Error('unexpected external request'); }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ax10', userId: '0812345' }) });
    assert.equal(response.status, 422);
    assert.match((await response.json()).error, /belum tersedia/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('pemeriksaan nickname menolak token tidak valid, mendukung tamu dari cache, dan menolak saat provider belum diset', async () => {
  const unauthorized = createServer(createHandler({ pool: { query() { throw Error('db touched'); } }, env: checkEnv, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => unauthorized.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${unauthorized.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tidak-valid' }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 401);
  } finally { await new Promise(resolve => unauthorized.close(resolve)); }
  const guestCached = createServer(createHandler({ pool: { async query(sql) { if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] }; if (sql.startsWith('SELECT id, ref_id AS "refId"')) return { rows: [] }; if (sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [{ nickname: 'TamuPro', region: 'ID', checked_at: new Date().toISOString() }] }; throw Error('unexpected SQL: ' + sql); } }, env: checkEnv, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => guestCached.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${guestCached.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).check.nickname, 'TamuPro');
  } finally { await new Promise(resolve => guestCached.close(resolve)); }
  let fetchCalls = 0;
  const inactive = createServer(createHandler({ pool: { async query(sql) { if (sql.startsWith('SELECT id, game, customer_format FROM products')) return { rows: [{ id: 'ml10', game: 'MOBILE LEGENDS', customer_format: 'ml_concat' }] }; if (sql.startsWith('SELECT id, ref_id AS "refId"') || sql.startsWith('SELECT nickname, region, checked_at FROM account_checks')) return { rows: [] }; throw Error('unexpected SQL: ' + sql); } }, env, fetchImpl: withAuth(async () => { fetchCalls++; return { ok: true, json: async () => ({}) }; }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => inactive.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${inactive.address().port}/api/check-account`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100' }) });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /belum aktif/);
    assert.equal(fetchCalls, 0);
  } finally { await new Promise(resolve => inactive.close(resolve)); }
});


test('brand baru (Genshin/Honkai uid_server dan Valorant riot) bisa diaktifkan', async () => {
  const inserts = [];
  const mirror = [
    { sku: 'gi60', name: 'Genshin 60 Genesis Crystals', game: 'Genshin Impact', category: 'Games', variant: 'Indonesia', price: 15000 },
    { sku: 'val5', name: 'Valorant 5 Points', game: 'Valorant', category: 'Games', variant: 'Indonesia', price: 8000 },
  ];
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: [{ user_id: ownerId }] };
    if (sql.startsWith('SELECT name, game, category, variant, price FROM supplier_products')) return { rows: mirror.filter(row => row.sku === params[0]) };
    if (sql.startsWith('INSERT INTO products')) { inserts.push(params); return { rows: [{ id: params[0], name: params[1], game: params[2], price: params[3], enabled: params[4] }] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async url => { throw Error('unexpected external request: ' + url); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = (sku, payload) => fetch(`${base}/api/admin/products/${sku}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(payload) });
    const genshin = await put('gi60', { price: 20000, enabled: true });
    assert.equal(genshin.status, 200);
    assert.equal((await genshin.json()).product.supported, true);
    assert.equal(inserts[0][5], 'uid_server');
    const valorant = await put('val5', { price: 12000, enabled: true });
    assert.equal(valorant.status, 200);
    assert.equal(inserts[1][5], 'riot');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('panel katalog mengirim semua baris supplier aktif tanpa dipotong', async () => {
  const rows = Array.from({ length: 230 }, (_, index) => ({ sku: `sku${index}`, name: `Item ${index}`, game: 'GENSHIN IMPACT', category: 'Games', variant: '', price: 1000 + index, synced_at: '2026-10-12T04:00:00Z' }));
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: [{ user_id: ownerId }] };
    if (sql.startsWith('SELECT sku, name, game, category, variant, price, synced_at FROM supplier_products')) return { rows };
    if (sql.startsWith('SELECT id, name, game, price, enabled')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async url => { throw Error('unexpected external request: ' + url); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/supplier-products`, { headers: authHeaders });
    assert.equal(response.status, 200);
    const { products } = await response.json();
    assert.equal(products.length, 230);
    assert.equal(products.every(item => item.supported), true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('login nomor HP menukar nomor jadi sesi tanpa membocorkan email', async () => {
  let tokenCall;
  const pool = { async query(sql, params) {
    assert.match(sql, /FROM auth\.users/);
    assert.deepEqual(params, ['+6281234567890']);
    return { rows: [{ email: 'aku@contoh.com' }] };
  } };
  const server = createServer(createHandler({ pool, env, fetchImpl: async (url, options) => {
    tokenCall = { url, options };
    return { ok: true, status: 200, json: async () => ({ access_token: 'access-fixture', refresh_token: 'refresh-fixture', user: { id: ownerId } }) };
  } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+6281234567890', password: 'rahasia6' }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { session: { access_token: 'access-fixture', refresh_token: 'refresh-fixture' } });
    assert.equal(tokenCall.url, 'https://sample.supabase.co/auth/v1/token?grant_type=password');
    assert.equal(tokenCall.options.headers.apikey, 'public-key');
    const sent = JSON.parse(tokenCall.options.body);
    assert.equal(sent.email, 'aku@contoh.com');
    assert.equal(sent.password, 'rahasia6');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('login nomor HP dengan kata sandi salah atau nomor tak dikenal selalu 401 tanpa bocoran', async () => {
  let external = 0;
  const pool = { async query() { return { rows: [{ email: 'aku@contoh.com' }] }; } };
  const wrong = createServer(createHandler({ pool, env, fetchImpl: async () => { external++; return { ok: false, status: 400, json: async () => ({ error_code: 'invalid_credentials', error_description: 'Invalid login credentials' }) }; } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => wrong.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${wrong.address().port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+6281234567890', password: 'salah-sekali' }) });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.match(body.error, /salah/i);
    assert.equal('email' in body, false);
    assert.equal(external, 1);
  } finally { await new Promise(resolve => wrong.close(resolve)); }
  const unknown = createServer(createHandler({ pool: { async query() { return { rows: [] }; } }, env, fetchImpl: async () => { external++; throw Error('external touched'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => unknown.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${unknown.address().port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+6289999999999', password: 'rahasia6' }) });
    assert.equal(response.status, 401);
    assert.equal(external, 1);
  } finally { await new Promise(resolve => unknown.close(resolve)); }
});

test('email belum dikonfirmasi saat login nomor HP dijawab dengan kode konfirmasi', async () => {
  const pool = { async query() { return { rows: [{ email: 'aku@contoh.com' }] }; } };
  const server = createServer(createHandler({ pool, env, fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error_code: 'email_not_confirmed', msg: 'Email not confirmed' }) }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+6281234567890', password: 'rahasia6' }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { needsConfirmation: true, email: 'aku@contoh.com' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('login nomor HP menolak input tidak valid tanpa menyentuh database', async () => {
  let touched = 0;
  const server = createServer(createHandler({ pool: { query() { touched++; throw Error('db touched'); } }, env, fetchImpl: async () => { touched++; throw Error('external touched'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    for (const body of [{ phone: '0812', password: 'rahasia6' }, { phone: '+6281234567890' }, { phone: '+6281234567890', password: '' }]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 400);
    }
    assert.equal(touched, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt read pulls Midtrans status when the webhook never arrived', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'pending';
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status, productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] };
    if (sql.includes("SET status = 'payment_paid'")) { if (status === 'pending') status = 'payment_paid'; return { rows: [{ id, price: 25000 }] }; }
    if (sql.includes("SET status = 'manual_review'")) return { rows: [] };
    if (sql.includes('paid_at IS NOT NULL')) return { rows: status === 'pending' ? [] : [{ id }] };
    if (sql.includes('digiflazz_claimed_at = now()')) { status = 'fulfillment_pending'; return { rows: [{ id, digi_sku: 'ml10', customer_no: '123100', price: 25000 }] }; }
    if (sql.includes('SET status = $2')) { status = 'fulfilled'; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const seen = [];
  const fetchImpl = withAuth(async url => {
    seen.push(url);
    if (url === `https://api.sandbox.midtrans.com/v2/${id}/status`) return { ok: true, status: 200, json: async () => ({ status_code: '200', order_id: id, transaction_status: 'settlement', gross_amount: '25000.00' }) };
    if (url === 'https://api.digiflazz.com/v1/transaction') return { ok: true, status: 200, json: async () => ({ data: { ref_id: id, buyer_sku_code: 'ml10', customer_no: '123100', status: 'Sukses', rc: '00' } }) };
    throw Error('unexpected external request: ' + url);
  });
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/${id}`, { headers: authHeaders });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).order.status, 'fulfilled');
    assert.deepEqual(seen, [`https://api.sandbox.midtrans.com/v2/${id}/status`, 'https://api.digiflazz.com/v1/transaction']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt read never flips an order on pending and closes expired ones', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let queries = 0, status = 'pending', midtransStatus = 'pending';
  const pool = { async query(sql) {
    queries++;
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status, productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] };
    if (sql.includes("status = 'payment_failed'")) { status = 'payment_failed'; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const fetchImpl = withAuth(async url => {
    if (url.endsWith('/status')) return { ok: true, status: 200, json: async () => ({ status_code: '200', order_id: id, transaction_status: midtransStatus, gross_amount: '25000.00' }) };
    throw Error('unexpected external request: ' + url);
  });
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/orders/${id}`;
    assert.equal((await (await fetch(url, { headers: authHeaders })).json()).order.status, 'pending');
    assert.equal(queries, 1);
    midtransStatus = 'expire';
    assert.equal((await (await fetch(url, { headers: authHeaders })).json()).order.status, 'payment_failed');
    assert.equal(queries, 4);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt read re-drives a paid order whose fulfillment never ran', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'payment_paid';
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status, productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] };
    if (sql.includes('digiflazz_claimed_at = now()')) { status = 'fulfillment_pending'; return { rows: [{ id, digi_sku: 'ml10', customer_no: '123100', price: 25000 }] }; }
    if (sql.includes('SET status = $2')) { status = 'fulfilled'; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const seen = [];
  const fetchImpl = withAuth(async url => {
    seen.push(url);
    if (url === 'https://api.digiflazz.com/v1/transaction') return { ok: true, status: 200, json: async () => ({ data: { ref_id: id, buyer_sku_code: 'ml10', customer_no: '123100', status: 'Sukses', rc: '00' } }) };
    throw Error('unexpected external request: ' + url);
  });
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/${id}`, { headers: authHeaders });
    assert.equal((await response.json()).order.status, 'fulfilled');
    assert.deepEqual(seen, ['https://api.digiflazz.com/v1/transaction']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt read re-checks Digiflazz while a fulfillment is still pending', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let status = 'fulfillment_pending';
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status, productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] };
    if (sql.includes('digi_checked_at = now()')) return { rows: [{ id, digi_sku: 'ml10', customer_no: '123100', price: 25000 }] };
    if (sql.includes('SET status = $2')) { status = 'fulfilled'; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const seen = [];
  const fetchImpl = withAuth(async url => {
    seen.push(url);
    if (url === 'https://api.digiflazz.com/v1/transaction') return { ok: true, status: 200, json: async () => ({ data: { ref_id: id, buyer_sku_code: 'ml10', customer_no: '123100', status: 'Sukses', rc: '00' } }) };
    throw Error('unexpected external request: ' + url);
  });
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/${id}`, { headers: authHeaders });
    assert.equal((await response.json()).order.status, 'fulfilled');
    assert.deepEqual(seen, ['https://api.digiflazz.com/v1/transaction']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('receipt read leaves Digiflazz alone while the re-check throttle holds', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let queries = 0;
  const pool = { async query(sql) {
    queries++;
    if (sql.startsWith('SELECT id, status, product_name')) return { rows: [{ id, status: 'fulfillment_pending', productName: '10 Diamonds', price: 25000, userId: '123', zoneId: '100' }] };
    if (sql.includes('digi_checked_at = now()')) return { rows: [] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const seen = [];
  const fetchImpl = withAuth(async url => { seen.push(url); throw Error('unexpected external request: ' + url); });
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/${id}`, { headers: authHeaders });
    assert.equal((await response.json()).order.status, 'fulfillment_pending');
    assert.deepEqual(seen, []);
    assert.equal(queries, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('login attempts are limited per IP and answer 429 with Retry-After', async () => {
  const handler = createHandler({ pool: { query() { throw Error('db touched'); } }, env: { ...env, RATE_LIMIT_LOGIN_MAX: '2' }, fetchImpl: async () => { throw Error('unexpected external request'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
    const post = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '08123456789', password: 'rahasia' }) });
    assert.notEqual((await post()).status, 429);
    assert.notEqual((await post()).status, 429);
    const blocked = await post();
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.match((await blocked.json()).error, /Terlalu banyak percobaan/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('rate limits can be switched off for controlled testing', async () => {
  const handler = createHandler({ pool: { query() { throw Error('db touched'); } }, env: { ...env, RATE_LIMIT_LOGIN_MAX: '1', RATE_LIMIT_DISABLED: '1' }, fetchImpl: async () => { throw Error('unexpected external request'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '08123456789', password: 'rahasia' }) });
      assert.notEqual(response.status, 429);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('global limit protects ordinary routes while webhooks use a separate bucket', async () => {
  const handler = createHandler({
    pool: { async query() { return { rows: [] }; } },
    env: { ...env, RATE_LIMIT_GLOBAL_MAX: '2', RATE_LIMIT_WEBHOOK_MAX: '1' },
    fetchImpl: async () => { throw Error('unexpected external request'); },
  });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    const blocked = await fetch(`${base}/api/health`);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

    const webhook = () => fetch(`${base}/api/webhooks/midtrans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.notEqual((await webhook()).status, 429);
    assert.equal((await webhook()).status, 429);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('production refuses to start with rate limiting disabled', () => {
  assert.throws(
    () => createHandler({ pool: {}, env: { ...env, NODE_ENV: 'production', STORE_URL: 'https://melonbyte.biz.id', RATE_LIMIT_DISABLED: '1' } }),
    /RATE_LIMIT_DISABLED/,
  );
});

test('account deletion request notifies support with the registered email', async () => {
  const seen = [];
  const pool = { async query(sql) { if (sql.includes('auth.users')) return { rows: [{ email: 'pembeli@contoh.id' }] }; throw Error('unexpected SQL: ' + sql); } };
  const mailEnv = { ...env, SUPPORT_EMAIL: 'dukungan@melonbyte.biz.id', BREVO_API_KEY: 'xkeysib-uji', MAIL_FROM: 'noreply@melonbyte.biz.id' };
  const fetchImpl = withAuth(async (url, options) => { seen.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 201 }; });
  const server = createServer(createHandler({ pool, env: mailEnv, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/account/deletion-request`, { method: 'POST', headers: authHeaders });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { requested: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(seen[0].body.to[0].email, 'dukungan@melonbyte.biz.id');
    assert.match(seen[0].body.subject, /penghapusan akun/i);
    assert.match(seen[0].body.htmlContent, /pembeli@contoh\.id/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('account deletion request fails clearly while the mailer is not ready', async () => {
  const pool = { async query() { throw Error('db should not be touched'); } };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('unexpected external request'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/account/deletion-request`, { method: 'POST', headers: authHeaders });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /belum dapat diproses/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('health endpoint reports database availability', async () => {
  const pool = { async query(sql) { assert.match(sql, /select 1/i); return { rows: [{ ok: 1 }] }; } };
  const server = createServer(createHandler({ pool, env, fetchImpl: () => { throw Error('external touched'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.db, 'ok');
    assert.match(body.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('health endpoint answers 503 while the database is unreachable', async () => {
  const pool = { async query() { throw Error('connection refused'); } };
  const server = createServer(createHandler({ pool, env, fetchImpl: () => { throw Error('external touched'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, db: 'error' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('penilaian hanya diterima untuk pesanan selesai dan dirangkum per layanan', async () => {
  const orderId = '33333333-3333-4333-8333-333333333333';
  let status = 'fulfilled';
  let simpan = null;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT status FROM orders WHERE owner_id')) return { rows: [{ status }] };
    if (sql.startsWith('INSERT INTO order_ratings')) { simpan = params; return { rows: [] } };
    if (sql.startsWith('SELECT count(*)::int AS count, avg(r.score)')) return { rows: [{ count: 3, average: 4.666 }] };
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('unexpected external request'); }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const kirim = (body) => fetch(`${base}/api/orders/${orderId}/rating`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(body) });
    assert.equal((await kirim({ score: 6 })).status, 400);
    assert.equal((await kirim({ score: 0 })).status, 400);
    assert.equal((await kirim({ score: 'lima' })).status, 400);
    status = 'pending';
    assert.equal((await kirim({ score: 5 })).status, 409);
    status = 'fulfilled';
    assert.equal((await kirim({ score: 5, note: 'x'.repeat(501) })).status, 400);
    const ok = await kirim({ score: 5, note: '  Pelayanan cepat  ' });
    assert.equal(ok.status, 200);
    assert.deepEqual(simpan, [orderId, ownerId, 5, 'Pelayanan cepat']);
    const ringkas = await fetch(`${base}/api/ratings?game=${encodeURIComponent('MOBILE LEGENDS')}`);
    assert.equal(ringkas.status, 200);
    assert.deepEqual((await ringkas.json()).rating, { count: 3, average: 4.7 });
    assert.equal((await fetch(`${base}/api/ratings`)).status, 400);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('sitemap memuat halaman publik dan hanya game dengan produk aktif', async () => {
  let querySql = '';
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT DISTINCT p.game FROM products')) {
      querySql = sql;
      return { rows: [{ game: 'MOBILE LEGENDS' }, { game: 'Free Fire' }] };
    }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: checkEnv });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/sitemap.xml`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/xml/);
    assert.match(body, /<loc>http:\/\/localhost:5173\/privasi<\/loc>/);
    assert.match(body, /\/game\/MOBILE%20LEGENDS/);
    assert.match(body, /\/game\/Free%20Fire/);
    assert.ok(!body.includes('/admin'));
    assert.match(querySql, /JOIN supplier_products s ON s\.sku = p\.digi_sku AND s\.synced_at = \(SELECT max\(synced_at\) FROM supplier_products\)/);
    assert.match(querySql, /p\.enabled = true AND p\.price > 0/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('production tanpa STORE_URL menolak start agar callback tidak jatuh ke localhost', () => {
  assert.throws(() => createHandler({ pool: {}, env: { ...checkEnv, MIDTRANS_ENV: 'production', STORE_URL: '' } }), /STORE_URL/);
});

const sumoWebhookEnv = { ...checkEnv, DIGIFLAZZ_TESTING: 'true', PAYMENT_PROVIDER: 'sumopod', SUMOPOD_ENV: 'sandbox', SUMOPOD_SANDBOX_KEY: 'sumo-sandbox-key', SUMOPOD_WEBHOOK_TOKEN: 'whtok_uji', MIDTRANS_SERVER_KEY: '' };

test('webhook sumopod menolak token salah tanpa menyentuh database', async () => {
  let calls = 0;
  const handler = createHandler({ pool: { query() { calls++; throw Error('db touched'); } }, env: sumoWebhookEnv, fetchImpl: async () => { calls++; throw Error('external touched'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/sumopod`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-token': 'salah' },
      body: JSON.stringify({ event_type: 'payment.completed', data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 25000, status: 'completed' } })
    });
    assert.equal(response.status, 401);
    assert.equal(calls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook sumopod menerima test event dengan token yang benar', async () => {
  const handler = createHandler({ pool: { query() { throw Error('db touched'); } }, env: sumoWebhookEnv, fetchImpl: async () => { throw Error('external touched'); } });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/sumopod`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-token': 'whtok_uji' },
      body: JSON.stringify({ event_type: 'payment.test', data: {} })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, applied: false });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('checkout sumopod membuat tautan QRIS dan menyimpan detail tagihan', async () => {
  let inserts = 0, stored, chargeUrl, chargeBody;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT id, name, price')) return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat' }] };
    if (sql.startsWith('SELECT id, status, payment_channel')) return { rows: [] };
    if (sql.startsWith('INSERT INTO orders')) { inserts++; assert.equal(params[3], 25000); return { rows: [] }; }
    if (sql.startsWith('UPDATE orders SET payment_channel')) { stored = params; return { rows: [] }; }
    throw Error('unexpected SQL: ' + sql);
  } };
  const handler = createHandler({ pool, env: { ...sumoWebhookEnv, CHECKOUT_ENABLED: 'true', STORE_URL: 'https://melonbyte.biz.id' }, fetchImpl: withAuth(async (url, options) => {
    chargeUrl = url;
    chargeBody = JSON.parse(options.body);
    return { ok: true, status: 201, json: async () => ({ payment_id: '33333333-3333-4333-8333-333333333333', order_id: chargeBody.order_id, amount: 25000, fee: 475, net_amount: 24525, payment_link_url: 'https://sumo.sandbox.pymnt.global/abc', status: 'pending', expires_at: '2026-11-05T09:00:00Z' }) };
  }) });
  const server = createServer(handler).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', price: 1 }) });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(chargeUrl, 'https://api-pay-sandbox.sumopod.com/api/v1/payments');
    assert.deepEqual(chargeBody, {
      order_id: body.orderId, amount: 25000, currency: 'IDR', expires_in_hours: 24, payment_method_type_code: 'QRIS',
      success_return_url: 'https://melonbyte.biz.id/struk/' + body.orderId, cancel_return_url: 'https://melonbyte.biz.id/struk/' + body.orderId
    });
    assert.equal(body.redirectUrl, 'https://sumo.sandbox.pymnt.global/abc');
    assert.equal(body.paymentDetail.provider, 'sumopod');
    assert.equal(body.paymentChannel, 'qris');
    assert.equal(inserts, 1);
    assert.equal(stored[1], 'qris');
    assert.equal(stored[2].provider, 'sumopod');
    assert.equal(stored[4], 'https://sumo.sandbox.pymnt.global/abc');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook Digiflazz sukses mengirim notifikasi Telegram pesanan selesai bila dikonfigurasi', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const secret = 'webhook-test-secret';
  const telegramCalls = [];
  const pool = { async query(sql) {
    if (sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    if (sql.includes('UPDATE orders SET status = $2')) {
      return { rows: [{ id, status: 'fulfilled', productName: '86 Diamonds', price: 21600, sn: 'SN-ML-86' }] };
    }
    throw Error('unexpected SQL: ' + sql);
  } };
  const fetchImpl = async (url, options) => {
    telegramCalls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const server = createServer(createHandler({
    pool,
    env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: secret, TELEGRAM_BOT_TOKEN: 'bot-token-test', TELEGRAM_CHAT_ID: '123456789' },
    fetchImpl,
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const raw = JSON.stringify({ data: { ref_id: id, buyer_sku_code: 'ml86', customer_no: '738155892031', status: 'Sukses', rc: '00', sn: 'SN-ML-86' } });
    const signature = createHmac('sha1', secret).update(raw, 'utf8').digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature': `sha1=${signature}` },
      body: raw,
    });
    assert.equal(response.status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(telegramCalls.length, 1);
    assert.equal(telegramCalls[0].url, 'https://api.telegram.org/botbot-token-test/sendMessage');
    assert.equal(telegramCalls[0].body.chat_id, '123456789');
    assert.match(telegramCalls[0].body.text, /Pesanan selesai/);
    assert.match(telegramCalls[0].body.text, /86 Diamonds/);
    assert.match(telegramCalls[0].body.text, /Rp 21\.600/);
    assert.match(telegramCalls[0].body.text, /SN-ML-86/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('voucher target kategori dan game hanya berlaku untuk produk yang cocok', async () => {
  const voucher = {
    code: 'OPENML', label: '', kind: 'fixed', value: 1500, min_order: 25000, max_discount: null,
    quota: 50, used: 0, per_user: 1, new_buyers_only: false, target_category: 'Games', target_game: 'MOBILE LEGENDS',
    active: true, ends_at: null,
  };
  let product = { id: 'ml86', name: '86 Diamonds', price: 25000, gangguan: false, game: 'MOBILE LEGENDS', category: 'Games' };
  const pool = {
    async query(sql) {
      if (sql.startsWith('SELECT id, name, price, gangguan')) return { rows: [product] };
      if (sql.startsWith('SELECT code, label, kind')) return { rows: [voucher] };
      if (sql.startsWith('SELECT count(*)::int AS count FROM voucher_redemptions')) return { rows: [{ count: 0 }] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('net touched'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const check = (productId) => fetch(`http://127.0.0.1:${server.address().port}/api/voucher`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ code: 'OPENML', productId }),
    });
    const okMl = await check('ml86');
    assert.equal(okMl.status, 200);
    assert.equal((await okMl.json()).voucher.discount, 1500);

    product = { id: 'ff100', name: '100 Diamonds', price: 25000, gangguan: false, game: 'FREE FIRE', category: 'Games' };
    const wrongGame = await check('ff100');
    assert.equal(wrongGame.status, 400);
    assert.match((await wrongGame.json()).error, /MOBILE LEGENDS/);

    voucher.target_game = null;
    const okGames = await check('ff100');
    assert.equal(okGames.status, 200);

    product = { id: 'dana25', name: 'DANA 25.000', price: 26000, gangguan: false, game: 'DANA', category: 'E-Money' };
    const wrongCat = await check('dana25');
    assert.equal(wrongCat.status, 400);
    assert.match((await wrongCat.json()).error, /kategori Games/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('admin dapat membuat voucher persentase dengan plafon dan target kategori/game', async () => {
  let savedParams = null;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: [{ user_id: ownerId }] };
      if (sql.startsWith('INSERT INTO vouchers')) { savedParams = params; return { rows: [{ code: params[0] }] }; }
      if (sql.startsWith('SELECT code, label, kind')) return { rows: [{ code: 'GAS4PCT', label: '', kind: 'percent', value: 4, min_order: 20000, max_discount: 5000, quota: 50, used: 0, per_user: 1, new_buyers_only: true, target_category: 'Games', target_game: null, active: true, ends_at: null }] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('net touched'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/vouchers`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ code: 'GAS4PCT', kind: 'percent', value: 4, maxDiscount: 5000, minOrder: 20000, quota: 50, perUser: 1, newBuyersOnly: true, isPublic: true, days: 30, targetCategory: 'Games', targetGame: null }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.code, 'GAS4PCT');
    assert.equal(savedParams[2], 'percent');
    assert.equal(savedParams[5], 5000);
    assert.equal(savedParams[9], 'Games');
    assert.equal(savedParams[10], null);
    assert.equal(savedParams[11], true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('syncCatalogAndNotify menyembunyikan produk gangguan dan mengirim alert Telegram sekali', async () => {
  const telegramCalls = [];
  let beforeActive = [
    { id: 'ml86', name: '86 Diamonds', game: 'MOBILE LEGENDS' },
    { id: 'ff100', name: '100 Diamonds', game: 'FREE FIRE' },
  ];
  const pool = {
    async query(sql) {
      if (sql.startsWith('SELECT p.id, p.name, p.game')) return { rows: beforeActive };
      if (sql.startsWith('INSERT INTO supplier_products')) return { rows: [] };
      if (sql.startsWith('DELETE FROM supplier_products')) return { rows: [] };
      if (sql.startsWith('SELECT p.id, p.price, s.category')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const fetchImpl = async (url, options) => {
    if (url.includes('api.digiflazz.com/v1/price-list')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { buyer_sku_code: 'ml86', product_name: '86 Diamonds', brand: 'MOBILE LEGENDS', category: 'Games', type: 'Umum', price: 20000, buyer_product_status: true, seller_product_status: true, unlimited_stock: true, stock: 0 },
            { buyer_sku_code: 'ff100', product_name: '100 Diamonds', brand: 'FREE FIRE', category: 'Games', type: 'Umum', price: 15000, buyer_product_status: true, seller_product_status: false, unlimited_stock: true, stock: 0 },
          ],
        }),
      };
    }
    if (url.includes('api.telegram.org')) {
      telegramCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  const testEnv = { DIGIFLAZZ_USERNAME: 'u', DIGIFLAZZ_API_KEY: 'k', TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: '12345' };
  const first = await syncCatalogAndNotify(pool, fetchImpl, testEnv);
  assert.equal(first.gone.length, 1);
  assert.equal(first.gone[0].id, 'ff100');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(telegramCalls.length, 1);
  assert.match(telegramCalls[0].text, /1 produk aktif sedang gangguan\/kosong di Digiflazz/);
  assert.match(telegramCalls[0].text, /FREE FIRE - 100 Diamonds/);

  beforeActive = [{ id: 'ml86', name: '86 Diamonds', game: 'MOBILE LEGENDS' }];
  const second = await syncCatalogAndNotify(pool, fetchImpl, testEnv);
  assert.equal(second.gone.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(telegramCalls.length, 1);
});

test('GET /api/vouchers/active mengembalikan voucher aktif publik tanpa autentikasi', async () => {
  const pool = {
    async query(sql) {
      assert.match(sql, /FROM\s+vouchers/i);
      assert.match(sql, /is_public\s*=\s*true/i);
      return {
        rows: [
          { code: 'OPENML', label: '', kind: 'fixed', value: 1500, min_order: 25000, max_discount: null, quota: 50, used: 3, per_user: 1, new_buyers_only: true, target_category: 'Games', target_game: 'MOBILE LEGENDS', ends_at: '2026-12-31T00:00:00Z' },
        ],
      };
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: async () => { throw Error('net touched'); } })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/vouchers/active`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.vouchers.length, 1);
    assert.equal(body.vouchers[0].code, 'OPENML');
    assert.equal(body.vouchers[0].remaining, 47);
    assert.equal(body.vouchers[0].targetCategory, 'Games');
    assert.equal(body.vouchers[0].targetGame, 'MOBILE LEGENDS');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('PATCH /api/admin/vouchers/:code dapat mengubah visibilitas isPublic tanpa mengirim active', async () => {
  let updatedParams = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM admin_users')) return { rows: [{ user_id: ownerId }] };
      if (sql.startsWith('UPDATE vouchers SET active = COALESCE')) {
        updatedParams = params;
        return { rows: [{ code: 'RAHASIA10' }] };
      }
      if (sql.startsWith('SELECT code, label, kind')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => { throw Error('net touched'); }) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/vouchers/RAHASIA10`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ isPublic: false }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(updatedParams, ['RAHASIA10', null, false]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('handleTelegramCommand /saldo mengecek deposit Digiflazz dan membalas ke Telegram', async () => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.digiflazz.com/v1/cek-saldo') {
      const body = JSON.parse(options.body);
      assert.equal(body.cmd, 'deposit');
      assert.equal(body.username, 'buyer');
      assert.equal(body.sign, createHash('md5').update('buyerapi-secretdepo').digest('hex'));
      return { ok: true, status: 200, json: async () => ({ data: { deposit: 175500 } }) };
    }
    if (url.includes('api.telegram.org')) {
      sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  const res = await handleTelegramCommand(fetchImpl, { ...env, TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: '12345' }, '/saldo');
  assert.equal(res.handled, true);
  assert.equal(res.balance, 175500);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Rp 175\.500/);
});

test('webhook Digiflazz rc 44 (saldo tidak cukup) menandai fulfillment_failed dan memberi alert Telegram', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const secret = 'webhook-test-secret';
  const telegramCalls = [];
  let updatedStatus = null;
  const pool = { async query(sql, params) {
    if (sql.startsWith('UPDATE account_check_logs')) return { rows: [] };
    if (sql.includes('UPDATE orders SET status = $2')) {
      updatedStatus = params[1];
      return { rows: [{ id, status: updatedStatus, productName: '86 Diamonds', price: 21600, sn: null }] };
    }
    throw Error('unexpected SQL: ' + sql);
  } };
  const fetchImpl = async (url, options) => {
    if (url.includes('api.telegram.org')) {
      telegramCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  const server = createServer(createHandler({
    pool,
    env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: secret, TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: '12345' },
    fetchImpl,
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const raw = JSON.stringify({ data: { ref_id: id, buyer_sku_code: 'ml86', customer_no: '738155892031', status: 'Gagal', rc: '44', message: 'Saldo tidak cukup' } });
    const signature = createHmac('sha1', secret).update(raw, 'utf8').digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature': `sha1=${signature}` }, body: raw,
    });
    assert.equal(response.status, 200);
    assert.equal(updatedStatus, 'fulfillment_failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(telegramCalls.length, 1);
    assert.match(telegramCalls[0].text, /Saldo Digiflazz tidak cukup/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('alert saldo menipis dan penjaga checkout 0ms menahan pesanan saat saldo cache kurang dari modal', async () => {
  resetBalanceCache();
  const telegramCalls = [];
  const testEnv = { ...env, TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: '12345', DIGIFLAZZ_LOW_BALANCE_RP: '100000' };
  const tgFetch = async (url, options) => {
    if (url.includes('api.telegram.org')) {
      telegramCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  try {
    setCachedBalance(50000, tgFetch, testEnv);
    setCachedBalance(40000, tgFetch, testEnv); // tidak spam ulang
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(telegramCalls.length, 1);
    assert.match(telegramCalls[0].text, /Saldo Digiflazz menipis: Rp 50\.000/);

    let midtransCalled = false;
    const pool = {
      async query(sql) {
        if (sql.startsWith('SELECT id, name, price, digi_sku')) {
          return { rows: [{ id: 'gp100', name: 'Google Play 100k', price: 91200, digi_sku: 'gp100', customer_format: 'plain', gangguan: false, game: 'GOOGLE PLAY INDONESIA', category: 'Voucher', admin_cost: 85400, admin: false }] };
        }
        throw Error('unexpected SQL: ' + sql);
      },
    };
    const server = createServer(createHandler({
      pool,
      env: testEnv,
      fetchImpl: withAuth(async (url, options) => {
        if (url.includes('api.telegram.org')) return tgFetch(url, options);
        midtransCalled = true;
        throw Error('Midtrans should not be called');
      }),
    })).listen(portAman(), '127.0.0.1');
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({ productId: 'gp100', userId: '08123456789' }),
      });
      assert.equal(res.status, 503);
      assert.equal(midtransCalled, false);
    } finally { await new Promise(resolve => server.close(resolve)); }
  } finally {
    resetBalanceCache();
  }
});

test('guest checkout berhasil tanpa login dan struk hanya bisa dibuka dengan guestToken', async () => {
  let savedHash = null;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT id, name, price, digi_sku')) {
        return { rows: [{ id: 'ml10', name: '10 Diamonds', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat', gangguan: false, game: 'MOBILE LEGENDS', category: 'Games', admin_cost: 20000, admin: false }] };
      }
      if (sql.startsWith('INSERT INTO orders')) {
        savedHash = params[14];
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE orders SET payment_channel')) return { rows: [] };
      if (sql.startsWith('SELECT id, status, product_name')) {
        if (params[0] === savedHash) return { rows: [{ id: params[1], status: 'pending', productName: '10 Diamonds', price: 25000 }] };
        return { rows: [] };
      }
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const fetchImpl = async (url) => {
    if (url.includes('midtrans.com/v2/charge')) {
      return { ok: true, status: 200, json: async () => ({ transaction_status: 'pending', expiry_time: '2026-10-15 12:35:07', actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  const server = createServer(createHandler({ pool, env, fetchImpl })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const voucherReject = await fetch(`${base}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', voucherCode: 'OPENML', contactPhone: '08123456789' }),
    });
    assert.equal(voucherReject.status, 401);

    const okRes = await fetch(`${base}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', contactPhone: '08123456789' }),
    });
    assert.equal(okRes.status, 201);
    const body = await okRes.json();
    assert.ok(body.guestToken);
    assert.equal(savedHash, createHash('sha256').update(body.guestToken).digest('hex'));

    const noToken = await fetch(`${base}/api/orders/${body.orderId}`);
    assert.equal(noToken.status, 401);

    const withToken = await fetch(`${base}/api/orders/${body.orderId}`, { headers: { 'x-guest-token': body.guestToken } });
    assert.equal(withToken.status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('MIDTRANS_USE_SNAP=true membuat transaksi Snap dan mengembalikan redirectUrl', async () => {
  let snapUrl = null;
  let snapBody = null;
  let savedRedirect = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM products')) return { rows: [{ id: 'ml10', name: '10 Diamond', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat', gangguan: false, game: 'MOBILE LEGENDS', category: 'Games', admin: false }] };
      if (sql.includes('FROM orders WHERE owner_id = $1 AND product_id')) return { rows: [] };
      if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
      if (sql.startsWith('UPDATE orders SET payment_channel = $2')) { savedRedirect = params[3]; return { rows: [] }; }
      if (sql.includes('FROM orders') && sql.includes('WHERE id = $1')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const snapEnv = { ...env, MIDTRANS_USE_SNAP: 'true' };
  const server = createServer(createHandler({
    pool, env: snapEnv,
    fetchImpl: withAuth(async (url, opts) => {
      snapUrl = url;
      snapBody = JSON.parse(opts.body);
      return { ok: true, status: 201, json: async () => ({ token: 'snap-tok-1', redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/snap-tok-1' }) };
    }),
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'qris' }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(snapUrl, 'https://app.sandbox.midtrans.com/snap/v1/transactions');
    assert.deepEqual(snapBody.enabled_payments, ['other_qris']);
    assert.equal(body.redirectUrl, 'https://app.sandbox.midtrans.com/snap/v4/redirection/snap-tok-1');
    assert.equal(savedRedirect, 'https://app.sandbox.midtrans.com/snap/v4/redirection/snap-tok-1');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('checkout anti klik-ganda hanya reuse dalam 30 detik dengan harga dan kanal bayar yang sama', async () => {
  let dedupSql = null;
  let dedupParams = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM products')) return { rows: [{ id: 'ml10', name: '10 Diamond', price: 25000, digi_sku: 'ML10', customer_format: 'ml_concat', gangguan: false, game: 'MOBILE LEGENDS', category: 'Games', admin: false }] };
      if (sql.includes('FROM orders WHERE owner_id = $1 AND product_id')) { dedupSql = sql; dedupParams = params; return { rows: [] }; }
      if (sql.startsWith('INSERT INTO orders')) return { rows: [] };
      if (sql.startsWith('UPDATE orders SET payment_channel = $2')) return { rows: [] };
      if (sql.includes('FROM orders') && sql.includes('WHERE id = $1')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({
    pool, env,
    fetchImpl: withAuth(async () => ({ ok: true, status: 201, json: async () => ({ actions: [{ name: 'generate-qr-code', url: 'https://api.sandbox.midtrans.com/v2/qris/x/qr-code' }] }) })),
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'ml10', userId: '12345', zoneId: '100', paymentMethod: 'qris' }),
    });
    assert.equal(response.status, 201);
    assert.match(dedupSql, /interval '30 seconds'/);
    assert.match(dedupSql, /price = \$6/);
    assert.match(dedupSql, /payment_channel, ''\) = \$7/);
    assert.equal(dedupParams[5], 25000);
    assert.equal(dedupParams[6], 'qris');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('voucher menolak produk yang allow_voucher = false dan menjaga batas anti-rugi modal + QRIS', async () => {
  let productRow = { id: 'wdp1', name: 'WDP', price: 30400, gangguan: false, game: 'MOBILE LEGENDS', allow_voucher: false, category: 'Games', admin_cost: 29850, admin: false };
  const pool = {
    async query(sql) {
      if (sql.includes('FROM products WHERE id = $1')) return { rows: [productRow] };
      if (sql.includes('FROM vouchers WHERE code = $1')) return { rows: [{ code: 'OPENML', label: '', kind: 'fixed', value: 1500, min_order: 25000, max_discount: null, quota: 50, used: 0, per_user: 1, new_buyers_only: false, target_category: 'Games', target_game: null, active: true, ends_at: null }] };
      if (sql.includes('FROM voucher_redemptions')) return { rows: [{ count: 0 }] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const blocked = await fetch(`${base}/api/voucher`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ code: 'OPENML', productId: 'wdp1' }) });
    assert.equal(blocked.status, 400);
    assert.match((await blocked.json()).error, /tidak berlaku untuk produk promo/);

    productRow = { ...productRow, allow_voucher: true };
    const allowed = await fetch(`${base}/api/voucher`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify({ code: 'OPENML', productId: 'wdp1' }) });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).voucher.discount, 1500);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('retry-fulfillment mengirim ref_id baru (-r1) agar Digiflazz tidak mengembalikan hasil gagal lama', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f807';
  let retryCount = 0;
  let seenDigiBody = null;
  let finalStatus = 'fulfillment_failed';
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM admin_users')) return { rows: [{ ok: 1 }] };
      if (sql.includes('digi_retry_count = COALESCE(digi_retry_count, 0) + 1')) {
        retryCount += 1;
        return { rows: [{ id }] };
      }
      if (sql.includes("SET status = 'fulfillment_pending'")) {
        return { rows: [{ id, digi_sku: 'pre36504231', customer_no: '082336844545', price: 20600, digi_retry_count: retryCount, cost: 21000 }] };
      }
      if (sql.includes("UPDATE orders SET status = $2")) {
        finalStatus = params[1];
        return { rows: [{ id, status: finalStatus, productName: 'SHOPEE PAY 20.000', price: 20600, sn: params[2] }] };
      }
      if (sql.includes('SELECT status, fulfillment_sn AS "sn"')) {
        return { rows: [{ status: finalStatus, sn: 'SN123', note: null }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({
    pool, env,
    fetchImpl: withAuth(async (url, opts) => {
      if (url === 'https://api.digiflazz.com/v1/transaction') {
        seenDigiBody = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ data: { ref_id: `${id}-r1`, buyer_sku_code: 'pre36504231', customer_no: '082336844545', status: 'Sukses', rc: '00', sn: 'SN123' } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }),
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/orders/${id}/retry-fulfillment`, {
      method: 'POST', headers: { ...authHeaders },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(seenDigiBody.ref_id, `${id}-r1`);
    assert.equal(body.status, 'fulfilled');
    assert.equal(body.sn, 'SN123');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook digiflazz menerima ref_id retry (-r1) dan memperbarui pesanan terkait', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f807';
  let updatedArgs = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('UPDATE orders SET status = $2')) {
        updatedArgs = params;
        return { rows: [{ id, status: 'fulfilled', productName: 'SHOPEE PAY 20.000', price: 20600, sn: 'SN-RETRY-1' }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: 'digi-secret' }, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const raw = JSON.stringify({ data: { ref_id: `${id}-r1`, buyer_sku_code: 'pre36504231', customer_no: '082336844545', status: 'Sukses', rc: '00', sn: 'SN-RETRY-1', message: 'Transaksi Sukses' } });
    const sig = createHmac('sha1', 'digi-secret').update(raw, 'utf8').digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-digiflazz-event': 'update', 'x-hub-signature': `sha1=${sig}` }, body: raw,
    });
    assert.equal(response.status, 200);
    assert.equal(updatedArgs[0], id);
    assert.equal(updatedArgs[1], 'fulfilled');
    assert.equal(updatedArgs[6], 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('auto-retry menjadwalkan ulang rc=02 tanpa notif Telegram dan menyamarkan status pembeli jadi loading', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f807';
  let scheduledRetry = null;
  let telegramSent = false;
  const pool = {
    async query(sql, params) {
      if (sql.includes('UPDATE orders SET status = $2')) {
        scheduledRetry = params[7];
        return { rows: [{ id, status: 'fulfillment_failed', productName: 'WDP', price: 27900, sn: null }] };
      }
      if (sql.includes('digi_next_retry_at AS "digiNextRetryAt"')) {
        return { rows: [{ id, status: 'fulfillment_failed', productName: 'WDP', price: 27900, discount: 0, voucherCode: null, userId: '123', zoneId: '456', sn: null, fulfillmentNote: 'Transaksi Gagal', refundNote: null, refundedAt: null, digiNextRetryAt: new Date(Date.now() + 60000).toISOString(), paymentChannel: 'qris', paymentDetail: null, paymentExpiresAt: null }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const envWithTg = { ...env, DIGIFLAZZ_WEBHOOK_SECRET: 'digi-secret', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: 'chat' };
  const server = createServer(createHandler({
    pool, env: envWithTg,
    fetchImpl: withAuth(async (url) => {
      if (String(url).includes('api.telegram.org')) telegramSent = true;
      return { ok: true, json: async () => ({}) };
    }),
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const raw = JSON.stringify({ data: { ref_id: id, buyer_sku_code: 'wdp1', customer_no: '123456', status: 'Gagal', rc: '02', message: 'Transaksi Gagal' } });
    const sig = createHmac('sha1', 'digi-secret').update(raw, 'utf8').digest('hex');
    const hook = await fetch(`${base}/api/webhooks/digiflazz`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-digiflazz-event': 'update', 'x-hub-signature': `sha1=${sig}` }, body: raw,
    });
    assert.equal(hook.status, 200);
    assert.equal(scheduledRetry, true);
    assert.equal(telegramSent, false);

    const orderRes = await fetch(`${base}/api/orders/${id}`, { headers: { ...authHeaders } });
    assert.equal(orderRes.status, 200);
    const orderBody = await orderRes.json();
    assert.equal(orderBody.order.status, 'fulfillment_pending');
    assert.equal(orderBody.order.fulfillmentNote, null);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('processDueAutoRetries mengklaim atomik dengan ref_id baru dan mengirim notif Telegram setelah percobaan ke-3 gagal', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f807';
  let seenRefId = null;
  let scheduledAfter3rd = null;
  let telegramText = '';
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM orders') && sql.includes('ORDER BY digi_next_retry_at ASC')) return { rows: [{ id }] };
      if (sql.includes('digi_retry_count = COALESCE(digi_retry_count, 0) + 1')) {
        return { rows: [{ id, digi_sku: 'wdp1', customer_no: '123456', price: 27900, digi_retry_count: 3, cost: 27277 }] };
      }
      if (sql.includes('UPDATE orders SET status = $2')) {
        scheduledAfter3rd = params[4];
        return { rows: [{ id, status: 'fulfillment_failed', productName: 'WDP', price: 27900, sn: null }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const count = await processDueAutoRetries(pool, async (url, opts) => {
    if (url === 'https://api.digiflazz.com/v1/transaction') {
      seenRefId = JSON.parse(opts.body).ref_id;
      return { ok: true, status: 200, json: async () => ({ data: { ref_id: `${id}-r3`, buyer_sku_code: 'wdp1', customer_no: '123456', status: 'Gagal', rc: '02', message: 'Transaksi Gagal' } }) };
    }
    if (String(url).includes('api.telegram.org')) {
      telegramText = JSON.parse(opts.body).text;
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }, { ...env, TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: 'chat' });
  assert.equal(count, 1);
  assert.equal(seenRefId, `${id}-r3`);
  assert.equal(scheduledAfter3rd, false);
  assert.match(telegramText, /3x percobaan ulang/);
});

test('rc=44 saldo Digiflazz tidak cukup tidak dijadwalkan auto-retry dan langsung kirim notif Telegram', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f807';
  let scheduledRetry = null;
  let telegramText = '';
  const pool = {
    async query(sql, params) {
      if (sql.includes('UPDATE orders SET status = $2')) {
        scheduledRetry = params[7];
        return { rows: [{ id, status: 'fulfillment_failed', productName: 'WDP', price: 27900, sn: null }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({
    pool, env: { ...env, DIGIFLAZZ_WEBHOOK_SECRET: 'digi-secret', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: 'chat' },
    fetchImpl: withAuth(async (url, opts) => {
      if (String(url).includes('api.telegram.org')) telegramText = JSON.parse(opts.body).text;
      return { ok: true, json: async () => ({}) };
    }),
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const raw = JSON.stringify({ data: { ref_id: id, buyer_sku_code: 'wdp1', customer_no: '123456', status: 'Gagal', rc: '44', message: 'Saldo tidak cukup' } });
    const sig = createHmac('sha1', 'digi-secret').update(raw, 'utf8').digest('hex');
    const hook = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/digiflazz`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-digiflazz-event': 'update', 'x-hub-signature': `sha1=${sig}` }, body: raw,
    });
    assert.equal(hook.status, 200);
    assert.equal(scheduledRetry, false);
    assert.match(telegramText, /Saldo Digiflazz tidak cukup/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('checkout menolak guest dan membatasi produk once_per_account serta new_buyers_only per akun dan ID tujuan', async () => {
  let productRow = { id: 'wdp1', name: 'WDP', price: 29000, digi_sku: 'WDP1', customer_format: 'ml_concat', gangguan: false, game: 'MOBILE LEGENDS', allow_voucher: false, once_per_account: true, new_buyers_only: false, category: 'Games', admin_cost: 29850, admin: false };
  let hasPriorOrder = true;
  const pool = {
    async query(sql) {
      if (sql.includes('FROM products WHERE id = $1')) return { rows: [productRow] };
      if (sql.includes('SELECT 1 FROM orders WHERE')) return { rows: hasPriorOrder ? [{ '?column?': 1 }] : [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const guestRes = await fetch(`${base}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId: 'wdp1', userId: '12345', zoneId: '100', paymentMethod: 'qris', contactEmail: 'a@b.com' }),
    });
    assert.equal(guestRes.status, 401);

    const onceRes = await fetch(`${base}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'wdp1', userId: '12345', zoneId: '100', paymentMethod: 'qris' }),
    });
    assert.equal(onceRes.status, 400);
    assert.match((await onceRes.json()).error, /1x transaksi per akun/);

    productRow = { ...productRow, once_per_account: false, new_buyers_only: true };
    const newBuyerRes = await fetch(`${base}/api/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ productId: 'wdp1', userId: '12345', zoneId: '100', paymentMethod: 'qris' }),
    });
    assert.equal(newBuyerRes.status, 400);
    assert.match((await newBuyerRes.json()).error, /khusus untuk pembeli baru/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('promo produk otomatis kembali ke harga coret setelah promo_ends_at kedaluwarsa', async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const pool = {
    async query(sql) {
      if (sql.includes('FROM products p')) {
        return {
          rows: [
            { id: 'wdp_exp', name: 'WDP Exp', game: 'MOBILE LEGENDS', price: 29000, originalPrice: 32600, promo_ends_at: past, allowVoucher: false, oncePerAccount: false, newBuyersOnly: false, format: 'ml_concat', gangguan: false, category: 'Games', admin_cost: 29850, admin: false },
            { id: 'wdp_live', name: 'WDP Live', game: 'MOBILE LEGENDS', price: 29000, originalPrice: 32600, promo_ends_at: future, allowVoucher: false, oncePerAccount: false, newBuyersOnly: false, format: 'ml_concat', gangguan: false, category: 'Games', admin_cost: 29850, admin: false },
          ],
        };
      }
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/products`);
    assert.equal(res.status, 200);
    const { products } = await res.json();
    const exp = products.find(p => p.id === 'wdp_exp');
    const live = products.find(p => p.id === 'wdp_live');
    assert.equal(exp.price, 32600);
    assert.equal(exp.originalPrice, undefined);
    assert.equal(exp.promoEndsAt, undefined);
    assert.equal(live.price, 29000);
    assert.equal(live.originalPrice, 32600);
    assert.ok(live.promoEndsAt);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook midtrans memverifikasi tanda tangan dengan MIDTRANS_SIGNATURE_KEY bila diisi', async () => {
  const id = '972c57da-6209-4502-81b4-5398ad77fd3d';
  const pool = {
    async query(sql) {
      if (sql.includes("UPDATE orders SET status = 'payment_paid'")) return { rows: [{ id, status: 'payment_paid' }] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const customEnv = { ...env, MIDTRANS_SERVER_KEY: 'Mid-server-api', MIDTRANS_SIGNATURE_KEY: 'Mid-sig-secret' };
  const server = createServer(createHandler({ pool, env: customEnv, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`;
    const baseBody = { order_id: id, status_code: '201', gross_amount: '27900.00', transaction_status: 'pending', fraud_status: 'accept' };

    const badSig = createHash('sha512').update(baseBody.order_id + baseBody.status_code + baseBody.gross_amount + customEnv.MIDTRANS_SERVER_KEY).digest('hex');
    const badRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...baseBody, signature_key: badSig }) });
    assert.equal(badRes.status, 401);

    const goodSig = createHash('sha512').update(baseBody.order_id + baseBody.status_code + baseBody.gross_amount + customEnv.MIDTRANS_SIGNATURE_KEY).digest('hex');
    const goodRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...baseBody, signature_key: goodSig }) });
    assert.equal(goodRes.status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('webhook settlement duplikat untuk pesanan yang sudah lunas tidak memicu alert Telegram', async () => {
  const id = 'f84ed1b6-5f1d-4bad-8c8a-5512ec8d46b9';
  let telegramCalled = false;
  const pool = {
    async query(sql) {
      if (sql.includes("SET status = 'payment_paid'") || sql.includes("SET status = 'manual_review'")) return { rows: [] };
      if (sql.includes('paid_at IS NOT NULL')) return { rows: [{ id }] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({
    pool, env: { ...env, TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: 'chat' },
    fetchImpl: async (url) => {
      if (String(url).includes('api.telegram.org')) telegramCalled = true;
      return { ok: true, json: async () => ({}) };
    },
  })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const notice = { order_id: id, status_code: '200', gross_amount: '30500.00', transaction_status: 'settlement' };
    notice.signature_key = createHash('sha512').update(id + notice.status_code + notice.gross_amount + env.MIDTRANS_SERVER_KEY).digest('hex');
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/midtrans`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).applied, false);
    assert.equal(telegramCalled, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('GET /api/orders/saved-targets mengembalikan riwayat ID tujuan milik akun yang login', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT DISTINCT ON (o.user_id, o.zone_id)')) {
        return { rows: [{ userId: '78621695', zoneId: '2153', nickname: 'MelonPlayer', createdAt: new Date().toISOString() }] };
      }
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/saved-targets?game=MOBILE%20LEGENDS`, { headers: { ...authHeaders } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.targets, [{ userId: '78621695', zoneId: '2153', nickname: 'MelonPlayer' }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('GET /api/admin/orders/:id mengizinkan admin melihat invoice pesanan pembeli lain dan menolak non-admin', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let isAdmin = false;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT user_id FROM admin_users')) return { rows: isAdmin ? [{ user_id: ownerId }] : [] };
      if (sql.includes('FROM orders WHERE id = $1')) {
        assert.equal(params[0], id);
        return { rows: [{ id, ownerId: '33333333-3333-4333-8333-333333333333', status: 'fulfilled', productName: 'Weekly Diamond Pass', price: 30500, discount: 0, voucherCode: null, userId: '78621695', zoneId: '2153', sn: 'SN123', fulfillmentNote: null, refundNote: null, refundedAt: null, digiNextRetryAt: null, paymentChannel: 'qris', paymentDetail: null, paymentExpiresAt: null, paidAt: null, createdAt: new Date().toISOString(), ratingScore: null, ratingNote: null }] };
      }
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const forbidden = await fetch(`${base}/api/admin/orders/${id}`, { headers: authHeaders });
    assert.equal(forbidden.status, 403);
    isAdmin = true;
    const allowed = await fetch(`${base}/api/admin/orders/${id}`, { headers: authHeaders });
    assert.equal(allowed.status, 200);
    const body = await allowed.json();
    assert.equal(body.order.id, id);
    assert.equal(body.order.productName, 'Weekly Diamond Pass');
    assert.equal(body.order.readOnly, true);
    assert.equal(body.order.ownerId, undefined);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('admin dapat mengunggah, membaca publik, dan menghapus logo merek lintas kategori', async () => {
  let isAdmin = false;
  const savedLogos = new Map();
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM admin_users')) return { rows: isAdmin ? [{ '?column?': 1 }] : [] };
      if (sql.includes('INSERT INTO brand_logos')) {
        const [brandKey, slug, contentType, buf] = params;
        savedLogos.set(slug, { brand_key: brandKey, slug, content_type: contentType, image_data: buf, source: 'upload', v: 100 });
        return { rows: [{ v: 100 }] };
      }
      if (sql.includes('SELECT content_type, image_data FROM brand_logos')) {
        const row = savedLogos.get(params[0]);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes('DELETE FROM brand_logos')) {
        savedLogos.delete(params[0]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const server = createServer(createHandler({ pool, env, fetchImpl: withAuth(async () => ({ ok: true, json: async () => ({}) })) })).listen(portAman(), '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jsonAuth = { ...authHeaders, 'content-type': 'application/json' };
  const pngPayload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(150, 1)]);
  const dataUrl = `data:image/png;base64,${pngPayload.toString('base64')}`;

  try {
    const forbidden = await fetch(`${base}/api/admin/brand-logos`, { method: 'PUT', headers: jsonAuth, body: JSON.stringify({ brand: 'Netflix', dataUrl }) });
    assert.equal(forbidden.status, 403);

    isAdmin = true;
    const badSvg = await fetch(`${base}/api/admin/brand-logos`, { method: 'PUT', headers: jsonAuth, body: JSON.stringify({ brand: 'Netflix', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }) });
    assert.equal(badSvg.status, 400);

    const uploaded = await fetch(`${base}/api/admin/brand-logos`, { method: 'PUT', headers: jsonAuth, body: JSON.stringify({ brand: 'Netflix', dataUrl }) });
    assert.equal(uploaded.status, 200);
    const upBody = await uploaded.json();
    assert.equal(upBody.brandKey, 'netflix');
    assert.equal(upBody.slug, 'netflix');
    assert.match(upBody.src, /^\/api\/brand-logos\/netflix\?v=/);

    const publicGet = await fetch(`${base}/api/brand-logos/netflix`);
    assert.equal(publicGet.status, 200);
    assert.equal(publicGet.headers.get('content-type'), 'image/png');
    assert.equal(publicGet.headers.get('x-content-type-options'), 'nosniff');
    await publicGet.arrayBuffer();

    const deleted = await fetch(`${base}/api/admin/brand-logos/netflix`, { method: 'DELETE', headers: authHeaders });
    assert.equal(deleted.status, 200);

    const afterDelete = await fetch(`${base}/api/brand-logos/netflix`);
    assert.equal(afterDelete.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('syncCatalogAndNotify otomatis mengalihkan SKU mati ke SKU cadangan aman lalu memulihkan ke SKU utama saat hidup kembali', async () => {
  const telegramCalls = [];
  let activeDigiSku = 'mlwdp';
  let primaryAlive = false;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT p.id, p.name, p.game')) {
        return { rows: [{ id: 'mlwdp', name: 'Weekly Diamond Pass', game: 'MOBILE LEGENDS', digi_sku: activeDigiSku }] };
      }
      if (sql.startsWith('INSERT INTO supplier_products') || sql.startsWith('DELETE FROM supplier_products')) return { rows: [] };
      if (sql.includes('FROM products WHERE enabled = true')) {
        return { rows: [{ id: 'mlwdp', name: 'Weekly Diamond Pass', game: 'MOBILE LEGENDS', price: 30000, digi_sku: activeDigiSku, price_mode: 'manual', original_price: null, promo_ends_at: null, failover_max_cost: null }] };
      }
      if (sql.startsWith('UPDATE products SET digi_sku = $2')) {
        activeDigiSku = params[1];
        return { rows: [] };
      }
      if (sql.startsWith('SELECT p.id, p.price, s.category')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const fetchImpl = async (url, options) => {
    if (url.includes('api.digiflazz.com/v1/price-list')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { buyer_sku_code: 'mlwdp', product_name: 'Weekly Diamond Pass', brand: 'MOBILE LEGENDS', category: 'Games', type: 'Umum', price: 28000, buyer_product_status: true, seller_product_status: primaryAlive, unlimited_stock: true, stock: 0 },
            { buyer_sku_code: 'mlwdp-b1', product_name: 'Weekly Diamond Pass (Backup)', brand: 'MOBILE LEGENDS', category: 'Games', type: 'Umum', price: 29000, buyer_product_status: true, seller_product_status: true, unlimited_stock: true, stock: 0 },
          ],
        }),
      };
    }
    if (url.includes('api.telegram.org')) {
      telegramCalls.push(JSON.parse(options.body).text);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw Error('unexpected fetch: ' + url);
  };
  const testEnv = { DIGIFLAZZ_USERNAME: 'u', DIGIFLAZZ_API_KEY: 'k', TELEGRAM_BOT_TOKEN: 'bot-tok', TELEGRAM_CHAT_ID: '12345' };

  const first = await syncCatalogAndNotify(pool, fetchImpl, testEnv);
  assert.equal(activeDigiSku, 'mlwdp-b1');
  assert.equal(first.failover.switched.length, 1);
  assert.equal(first.gone.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(telegramCalls.some((t) => /Auto-failover.*mlwdp -> mlwdp-b1/.test(t)));

  primaryAlive = true;
  const second = await syncCatalogAndNotify(pool, fetchImpl, testEnv);
  assert.equal(activeDigiSku, 'mlwdp');
  assert.equal(second.failover.recovered.length, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(telegramCalls.some((t) => /SKU utama pulih.*mlwdp/.test(t)));
});

test('processDueAutoRetries otomatis mengalihkan retry gagal ke SKU cadangan aman dan menolak cadangan yang rugi', async () => {
  const id = '165293dd-696f-4ca8-bd5d-02da2c27f808';
  let backupCost = 28500;
  let sentSku = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('digi_retry_count = COALESCE(digi_retry_count, 0) + 1')) {
        const chosenSku = params.length >= 3 ? params[2] : 'mlwdp';
        return { rows: [{ id, digi_sku: chosenSku, customer_no: '123456', price: 29500, digi_retry_count: 1, cost: backupCost }] };
      }
      if (sql.includes('FROM orders') && sql.includes('ORDER BY digi_next_retry_at ASC')) {
        return { rows: [{ id, product_id: 'mlwdp', digi_sku: 'mlwdp', price: 29500 }] };
      }
      if (sql.includes('FROM supplier_products WHERE')) {
        return { rows: [{ id: 'mlwdp-b1', name: 'Weekly Diamond Pass', game: 'MOBILE LEGENDS', category: 'Games', price: backupCost }] };
      }
      if (sql.includes('FROM products WHERE id = $1')) {
        return { rows: [{ id: 'mlwdp', name: 'Weekly Diamond Pass', game: 'MOBILE LEGENDS', price: 29500, digi_sku: 'mlwdp', price_mode: 'manual', failover_max_cost: null }] };
      }
      if (sql.includes('UPDATE orders SET status = $2')) {
        return { rows: [{ id, status: 'fulfilled', productName: 'WDP', price: 29500, sn: 'SN-OK' }] };
      }
      if (sql.includes('SELECT id, owner_id, product_name')) return { rows: [] };
      throw Error('unexpected SQL: ' + sql);
    },
  };
  const fetchImpl = async (url, opts) => {
    if (url === 'https://api.digiflazz.com/v1/transaction') {
      const body = JSON.parse(opts.body);
      sentSku = body.buyer_sku_code;
      return { ok: true, status: 200, json: async () => ({ data: { ref_id: `${id}-r1`, buyer_sku_code: sentSku, customer_no: '123456', status: 'Sukses', rc: '00', sn: 'SN-OK' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  // Modal cadangan 28500 aman untuk harga jual 29500 -> dialihkan ke mlwdp-b1
  await processDueAutoRetries(pool, fetchImpl, env);
  assert.equal(sentSku, 'mlwdp-b1');

  // Modal cadangan 29500 melebihi batas impas QRIS (29293) -> ditolak, tetap retry SKU lama
  backupCost = 29500;
  sentSku = null;
  await processDueAutoRetries(pool, fetchImpl, env);
  assert.equal(sentSku, 'mlwdp');
});

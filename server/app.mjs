import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { paidStatus, paymentSignature, validateCheckout, verifiedPayment, customerNo as buildCustomerNo } from './core.mjs';
import { paymentProvider, sumopodBody, sumopodConfig, sumopodExpiresAt, sumopodMethods, sumopodPaymentDetail, sumopodReady, sumopodTokenValid, sumopodWebhook } from './sumopod.mjs';
import { fetchSupplierCatalog } from './catalog.mjs';
import { checkGames, checkableGame, checkReady, checkReport, checkRequest, checkResult, cleanNickname, maxChecksPerDay } from './check.mjs';
import { suggestPrice, voucherDiscount } from '../src/pricing.mjs';
import { mailReady, orderEmail, sendOrderEmail } from './mail.mjs';
import { clientIp, createRateLimiter } from './ratelimit.mjs';
import { detectImageType, refreshCatalogBrandIcons, refreshGameIcons } from './game-icons.mjs';
import { findBackupCandidates, maxSafeCost, pickBestFailover } from './failover.mjs';
import { decodeGameFromPath, isPublicSeoPath, parseSameAs, renderSeoHtml } from './seo.mjs';

const idPattern = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const guestTokenHash = (raw) => {
  const token = String(raw || '').trim();
  return /^[a-f0-9]{32,128}$/i.test(token) ? createHash('sha256').update(token).digest('hex') : null;
};
const requestGuestToken = (req) => req.headers['x-guest-token'] || new URL(req.url, 'http://localhost').searchParams.get('token') || '';
// ponytail: Format tujuan per brand. Brand di luar daftar ini hanya dapat disimpan sebagai draf harga
// sampai format tujuannya dipastikan. Telco/e-money/PLN/TV = input polos (nomor tujuan apa adanya).
// Genshin/Honkai memakai uid_server (UID|server; token server mengikuti petunjuk seller "[UID]|[Server]"); Valorant memakai Riot ID bertag apa adanya (riot).
const customerFormats = {
  'MOBILE LEGENDS': 'ml_concat',
  'FREE FIRE': 'plain',
  'GENSHIN IMPACT': 'uid_server', 'HONKAI STAR RAIL': 'uid_server',
  'VALORANT': 'riot',
  'SPEED DRIFTERS': 'plain', 'PERTAMINA GAS': 'plain',
  'TELKOMSEL': 'plain', 'INDOSAT': 'plain', 'XL': 'plain', 'AXIS': 'plain', 'TRI': 'plain', 'SMARTFREN': 'plain', 'BY.U': 'plain',
  'DANA': 'plain', 'GO PAY': 'plain', 'OVO': 'plain', 'SHOPEE PAY': 'plain',
  'PLN': 'plain', 'K-VISION DAN GOL': 'plain',
};
// Blueprint kategori: brand baru di kategori ini otomatis memakai input nomor/ID polos,
// jadi kategori produk baru tidak perlu ditambahkan satu per satu di customerFormats.
const categoryFormats = {
  'Voucher': 'plain',
  'Pulsa': 'plain',
  'Data': 'plain',
  'Masa Aktif': 'plain',
  'Paket SMS & Telpon': 'plain',
  'Aktivasi Voucher': 'plain',
  'Aktivasi Perdana': 'plain',
  'E-Money': 'plain',
  'TV': 'plain',
  'PLN': 'plain',
  'Gas': 'plain',
};
const formatFor = (game, category) => customerFormats[String(game || '').toUpperCase()] || categoryFormats[String(category || '').trim()] || null;
const error = (status, message) => Object.assign(new Error(message), { status });
const checkDiagnostic = (response, reply, expected) => {
  const result = checkResult(reply, expected);
  return `http=${response.status} status=${result?.status || '-'} sku_match=${result !== null} customer_match=${result !== null} reply_type=${typeof reply}`;
};
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const paymentEnvironment = env => paymentProvider(env) === 'sumopod'
  ? (env.SUMOPOD_ENV === 'production' ? 'production' : 'sandbox')
  : (env.MIDTRANS_ENV === 'production' ? 'production' : 'sandbox');
const providerReady = env => paymentProvider(env) === 'sumopod' ? sumopodReady(env) : Boolean(env.MIDTRANS_SERVER_KEY);
const ready = env => Boolean(env.DATABASE_URL && providerReady(env) && env.DIGIFLAZZ_USERNAME && env.DIGIFLAZZ_API_KEY && ((paymentEnvironment(env) === 'sandbox' && env.DIGIFLAZZ_TESTING === 'true') || (paymentEnvironment(env) === 'production' && env.DIGIFLAZZ_TESTING === 'false')));
const checkoutReady = env => env.CHECKOUT_ENABLED === 'true' && ready(env);
// ponytail: Kanal pembayaran spesifik memakai Core API /v2/charge. Halaman invoice ini sendiri yang menampilkan QR/VA, bukan pengalihan ke Snap.
// Semua id di bawah sudah diverifikasi 200 di /v2/charge sandbox; samakan dengan PAYMENT_METHODS di src/App.jsx dan kanal aktif di dashboard Midtrans.
// ponytail: fee VA/Mandiri flat (Rp 4.000 + PPN) cuma masuk akal di pesanan besar - kanal ini ditolak di bawah ambang.
const VA_MIN_ORDER = 100000;
const VA_METHOD_IDS = new Set(['bca_va', 'bni_va', 'bri_va', 'permata_va', 'mandiri_bill']);
// ponytail: QRIS dapat dibuat lewat beberapa acquirer. Urutannya diambil dari MIDTRANS_QRIS_ACQUIRERS (dipisah koma);
// nama lama MIDTRANS_QRIS_ACQUIRER tetap dihormati. Bila kanal pertama sedang gangguan, kanal berikutnya dicoba
// memakai order_id yang sama, dan Midtrans menolak order_id ganda sehingga tidak mungkin ada tagihan dobel.
const qrisAcquirers = (env) => {
  const daftar = String(env.MIDTRANS_QRIS_ACQUIRERS || env.MIDTRANS_QRIS_ACQUIRER || 'airpay shopee,gopay')
    .split(',').map((item) => item.trim()).filter(Boolean);
  const unik = [...new Set(daftar)];
  return unik.length ? unik : ['airpay shopee'];
};
const PAYMENT_METHODS = {
  qris: (id, storeUrl, env) => ({ payment_type: 'qris', qris: { acquirer: qrisAcquirers(env)[0] } }),
  bca_va: () => ({ payment_type: 'bank_transfer', bank: 'bca' }),
  bni_va: () => ({ payment_type: 'bank_transfer', bank: 'bni' }),
  bri_va: () => ({ payment_type: 'bank_transfer', bank: 'bri' }),
  permata_va: () => ({ payment_type: 'bank_transfer', bank: 'permata' }),
  mandiri_bill: () => ({ payment_type: 'echannel', echannel: { bill_info1: 'Pembayaran pesanan', bill_info2: 'Melonbyte' } }),
  gopay_app: (id, storeUrl) => ({ payment_type: 'gopay', gopay: { enable_callback: true, callback_url: `${storeUrl.replace(/\/$/, '')}/struk/${id}` } }),
  shopeepay: (id, storeUrl) => ({ payment_type: 'shopeepay', shopeepay: { callback_url: `${storeUrl.replace(/\/$/, '')}/struk/${id}` } }),
};
const SNAP_PAYMENTS = {
  qris: ['other_qris'],
  bca_va: ['bca_va'],
  bni_va: ['bni_va'],
  bri_va: ['bri_va'],
  permata_va: ['permata_va'],
  mandiri_bill: ['echannel'],
  gopay_app: ['gopay'],
  shopeepay: ['shopeepay'],
};
const useMidtransSnap = (env) => /^(1|true|yes)$/i.test(String(env.MIDTRANS_USE_SNAP || '').trim());
// ponytail: Midtrans default QRIS hanya 15 menit. TTL dipatok eksplisit supaya hitung mundur di invoice
// dan masa berlaku tagihan di gateway tidak pernah berbeda. 30 menit cukup untuk pindah aplikasi bank.
function customExpiry(env) {
  const menit = Number.parseInt(env.PAYMENT_TTL_MINUTES, 10);
  return { expiry_duration: Number.isInteger(menit) && menit >= 5 && menit <= 1440 ? menit : 30, unit: 'minute' };
}
// ponytail: satu daftar kolom dipakai pembacaan struk dan rekonsiliasi supaya bentuk respons selalu sama.
const PAYMENT_DETAIL_COLUMNS = 'payment_channel AS "paymentChannel", payment_detail AS "paymentDetail", payment_expires_at AS "paymentExpiresAt", redirect_url AS "redirectUrl", created_at AS "createdAt", paid_at AS "paidAt", updated_at AS "updatedAt"';

// ponytail: simpan hanya field yang dipakai halaman invoice; URL dari Midtrans divalidasi supaya tidak ada tautan asing yang dirender.
function paymentDetail(method, charge) {
  const actionUrl = (name) => (Array.isArray(charge?.actions) ? charge.actions.find((item) => item?.name === name) : null)?.url;
  const safeUrl = (value, schemes) => (typeof value === 'string' && schemes.some((scheme) => value.startsWith(scheme)) ? value : undefined);
  if (method === 'qris') {
    const qrUrl = safeUrl(actionUrl('generate-qr-code'), ['https://api.']);
    return qrUrl ? { qrUrl } : null;
  }
  if (method === 'gopay_app') {
    const deeplink = safeUrl(actionUrl('deeplink-redirect'), ['https://', 'gojek://', 'gopay://']);
    const qrUrl = safeUrl(actionUrl('generate-qr-code'), ['https://api.', 'https://merchants-app.'])
      || safeUrl(actionUrl('generate-qr-code-v2'), ['https://api.', 'https://merchants-app.']);
    return deeplink ? { deeplink } : qrUrl ? { qrUrl } : null;
  }
  if (method === 'gopay' || method === 'shopeepay') {
    const qrUrl = safeUrl(actionUrl('generate-qr-code-v2') || actionUrl('generate-qr-code'), ['https://api.']);
    const deeplink = safeUrl(actionUrl('deeplink-redirect'), ['https://', 'gojek://', 'gopay://', 'shopee://']);
    return qrUrl || deeplink ? { ...(qrUrl ? { qrUrl } : {}), ...(deeplink ? { deeplink } : {}) } : null;
  }
  if (method === 'mandiri_bill') {
    return typeof charge?.bill_key === 'string' && typeof charge?.biller_code === 'string' ? { billerCode: charge.biller_code, billKey: charge.bill_key } : null;
  }
  const va = Array.isArray(charge?.va_numbers) ? charge.va_numbers.find((item) => typeof item?.va_number === 'string') : null;
  const vaNumber = va?.va_number || (typeof charge?.permata_va_number === 'string' ? charge.permata_va_number : null);
  return vaNumber ? { bank: String(va?.bank || method.replace(/_va$/, '')), vaNumber } : null;
}

// ponytail: expiry_time ditulis di jam Jakarta tanpa zona; parse sebagai +07:00 supaya hitung mundur invoice benar.
function expiryDate(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw.replace(' ', 'T')}+07:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// ponytail: cermin katalog supplier disimpan di DB; pembacaan selalu memakai hasil sinkron terakhir.
const supplierRowWhere = 'synced_at = (SELECT max(synced_at) FROM supplier_products)';

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

function sendXml(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
  res.end(value);
}

async function readJson(req, maxBytes = 8192) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw error(415, 'Gunakan JSON.');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > maxBytes) throw error(413, 'Data terlalu besar.');
  }
  try { return JSON.parse(text); } catch { throw error(400, 'JSON tidak valid.'); }
}

async function loadBrandLogoMap(pool) {
  try {
    const { rows } = await pool.query('SELECT brand_key, slug, source, EXTRACT(EPOCH FROM updated_at)::bigint AS v FROM brand_logos');
    const map = {};
    for (const row of rows) {
      const key = String(row.brand_key || '').trim().toLowerCase();
      if (!key || !row.slug) continue;
      map[key] = { src: `/api/brand-logos/${row.slug}?v=${row.v || 1}`, slug: row.slug, source: row.source || 'upload' };
    }
    return map;
  } catch {
    return {};
  }
}

async function externalJson(fetchImpl, url, options) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    const failure = error(502, 'Layanan eksternal gagal.');
    failure.upstreamStatus = response.status;
    throw failure;
  }
  return response.json();
}

async function authenticatedAdmin(req, pool, fetchImpl, env) {
  const ownerId = await authenticatedOwner(req, fetchImpl, env);
  const { rows } = await pool.query('SELECT user_id FROM admin_users WHERE user_id = $1', [ownerId]);
  if (!rows[0]) throw error(403, 'Akses admin diperlukan.');
  return ownerId;
}

// ponytail: harga modal hanya dipakai untuk akun admin; server yang menentukan, bukan browser.
function modalAdmin(row, fallback) {
  const cost = Number(row?.admin_cost);
  return row?.admin === true && Number.isSafeInteger(cost) && cost > 0 ? cost : fallback;
}

async function authenticatedOwner(req, fetchImpl, env) {
  const token = /^Bearer ([^\s,]{1,8192})$/i.exec(req.headers.authorization || '')?.[1];
  if (!token) throw error(401, 'Silakan masuk terlebih dahulu.');
  let url;
  try { url = new URL(env.SUPABASE_URL); } catch { throw error(503, 'Autentikasi belum siap.'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !env.SUPABASE_ANON_KEY) throw error(503, 'Autentikasi belum siap.');
  let response;
  try {
    response = await fetchImpl(new URL('/auth/v1/user', url).href, {
      method: 'GET', headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${token}` },
      redirect: 'error', signal: AbortSignal.timeout(12000)
    });
  } catch { throw error(502, 'Autentikasi tidak tersedia.'); }
  if (response.status === 401 || response.status === 403) throw error(401, 'Sesi tidak valid.');
  if (!response.ok) throw error(502, 'Autentikasi tidak tersedia.');
  let user;
  try { user = await response.json(); } catch { throw error(502, 'Respons autentikasi tidak valid.'); }
  if (!user || typeof user.id !== 'string' || !idPattern.test(user.id)) throw error(401, 'Sesi tidak valid.');
  if (!user.email_confirmed_at && !user.phone_confirmed_at) throw error(403, 'Verifikasi email atau nomor HP akun Anda terlebih dahulu.');
  return user.id;
}

const AUTO_RETRY_MAX = 3;

function effectiveProductPricing(row, nowMs = Date.now()) {
  const endsMs = row?.promo_ends_at ? Date.parse(row.promo_ends_at) : NaN;
  const expired = Number.isFinite(endsMs) && endsMs <= nowMs;
  const orig = Number(row?.original_price);
  const hasOrig = Number.isSafeInteger(orig) && orig > Number(row?.price);
  const price = expired && hasOrig ? orig : Number(row?.price);
  return {
    price,
    originalPrice: !expired && hasOrig ? orig : null,
    promoEndsAt: !expired && Number.isFinite(endsMs) ? new Date(endsMs).toISOString() : null,
    expired,
  };
}

export function digiRefId(row) {
  const retry = Number(row?.digi_retry_count || 0);
  return retry > 0 ? `${row.id}-r${retry}` : row.id;
}

export function parseDigiRefId(refId) {
  const raw = String(refId || '').trim();
  const match = raw.match(/^(.*?)(?:-r([1-9]\d*))?$/);
  if (!match || !idPattern.test(match[1])) return null;
  return { orderId: match[1], retryCount: match[2] ? Number(match[2]) : 0 };
}

export function digiRequest(row, env) {
  const refId = digiRefId(row);
  return {
    username: env.DIGIFLAZZ_USERNAME,
    buyer_sku_code: row.digi_sku,
    customer_no: row.customer_no,
    ref_id: refId,
    sign: createHash('md5').update(env.DIGIFLAZZ_USERNAME + env.DIGIFLAZZ_API_KEY + refId).digest('hex'),
    ...(env.DIGIFLAZZ_TESTING === 'true' ? { testing: true } : {}),
    // ponytail: batas harga yang mau dibayar = harga modal supplier, bukan harga jual; voucher besar tidak boleh membuat pesanan mustahil dipenuhi.
    ...(row.cost ? { max_price: Number(row.cost) } : {})
  };
}

async function submitDigi(pool, fetchImpl, env, row) {
  try {
    const response = await externalJson(fetchImpl, 'https://api.digiflazz.com/v1/transaction', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(digiRequest(row, env))
    });
    const data = response?.data;
    // Ambiguous or mismatched responses require manual review, never an automatic fresh ref_id.
    let status = 'manual_review';
    if (data?.ref_id === digiRefId(row) && data?.buyer_sku_code === row.digi_sku && data?.customer_no === row.customer_no) {
      if (data.status === 'Sukses' && data.rc === '00') status = 'fulfilled';
      else if (data.status === 'Gagal' && ['02', '44'].includes(String(data.rc))) status = 'fulfillment_failed';
      else if (String(data.status || '').trim().toLowerCase() === 'pending') status = 'fulfillment_pending';
    }
    const sn = typeof data?.sn === 'string' && data.sn.trim() ? data.sn.trim().slice(0, 120) : null;
    const note = typeof data?.message === 'string' && data.message.trim() ? data.message.trim().slice(0, 200) : null;
    const retryCount = Number(row?.digi_retry_count || 0);
    const willAutoRetry = status === 'fulfillment_failed' && String(data?.rc) === '02' && retryCount < AUTO_RETRY_MAX;
    const { rows: done } = await pool.query("UPDATE orders SET status = $2, fulfillment_sn = COALESCE($3, fulfillment_sn), fulfillment_note = COALESCE($4, fulfillment_note), digi_next_retry_at = CASE WHEN $5::boolean THEN now() + interval '75 seconds' ELSE NULL END, updated_at = now() WHERE id = $1 AND status = 'fulfillment_pending' RETURNING id, status, product_name AS \"productName\", price, fulfillment_sn AS \"sn\"", [row.id, status, sn, note, willAutoRetry]);
    if (done[0]?.status === 'fulfilled') {
      notifyOrder(pool, fetchImpl, env, 'fulfilled', row.id);
      const priceLabel = Number.isFinite(Number(done[0].price)) ? ` · Rp ${new Intl.NumberFormat('id-ID').format(Number(done[0].price))}` : '';
      sendTelegramAlert(fetchImpl, env, `Pesanan selesai · ${done[0].productName || row.digi_sku || 'Produk'}${priceLabel} · pesanan ${row.id}${done[0].sn ? ` · SN: ${done[0].sn}` : ''}`);
    } else if (done[0]?.status === 'fulfillment_failed' && !willAutoRetry) {
      notifyOrder(pool, fetchImpl, env, 'failed', row.id);
      const reason = String(data?.rc) === '44'
        ? 'Saldo Digiflazz tidak cukup — isi saldo lalu klik Kirim ulang di Admin'
        : retryCount >= AUTO_RETRY_MAX
          ? 'Pengiriman Digiflazz gagal setelah 3x percobaan ulang'
          : 'Pengiriman Digiflazz gagal';
      alertPayment(fetchImpl, env, row.id, reason, note || 'transaksi gagal di provider');
    } else if (done[0]?.status === 'manual_review') alertPayment(fetchImpl, env, row.id, 'Pengiriman Digiflazz belum pasti', note || 'balasan tidak final');
  } catch (err) {
    console.error('Digiflazz request unresolved; reconcile ref_id manually:', row.id, err?.upstreamStatus ? `HTTP ${err.upstreamStatus}` : '', err.message);
    const { rows } = await pool.query("UPDATE orders SET status = 'manual_review', updated_at = now() WHERE id = $1 AND status = 'fulfillment_pending' RETURNING id", [row.id]);
    // ponytail: pesanan yang sudah dibayar tidak boleh menggantung diam-diam; kegagalan pengiriman selalu memicu alarm.
    if (rows[0]) alertPayment(fetchImpl, env, row.id, 'Pengiriman Digiflazz gagal', err?.message ? String(err.message).slice(0, 160) : 'tanpa keterangan');
  }
}

// ponytail: Transisi "sudah dibayar" digunakan oleh notifikasi webhook dan rekonsiliasi tarik-status; claim atomik mencegah submit Digi ganda.
async function claimAndFulfill(pool, fetchImpl, env, orderId) {
  // Atomic claim across processes; never auto-resubmit after a network timeout/crash.
  const claim = await pool.query(`UPDATE orders SET status = 'fulfillment_pending', digiflazz_claimed_at = now(), updated_at = now()
    WHERE id = $1 AND status = 'payment_paid' AND digiflazz_claimed_at IS NULL
    RETURNING id, digi_sku, customer_no, price, digi_retry_count,
      (SELECT price FROM supplier_products WHERE sku = orders.digi_sku) AS cost`, [orderId]);
  if (!claim.rows[0]) return false;
  notifyOrder(pool, fetchImpl, env, 'paid', orderId);
  await submitDigi(pool, fetchImpl, env, claim.rows[0]);
  return true;
}

export async function processDueAutoRetries(pool, fetchImpl, env = process.env) {
  if (!ready(env)) return 0;
  const { rows } = await pool.query(`SELECT id, product_id, digi_sku, price FROM orders
    WHERE status = 'fulfillment_failed' AND paid_at IS NOT NULL AND refunded_at IS NULL
      AND digi_next_retry_at IS NOT NULL AND digi_next_retry_at <= now()
      AND COALESCE(digi_retry_count, 0) < $1
    ORDER BY digi_next_retry_at ASC LIMIT 10`, [AUTO_RETRY_MAX]);
  let activeSupplier = null;
  const provider = paymentProvider(env);
  let count = 0;
  for (const row of rows) {
    const id = row.id;
    let nextSku = null;
    let switchedNote = '';
    if (row.product_id) {
      try {
        if (activeSupplier === null) {
          const { rows: supRows } = await pool.query(`SELECT sku AS id, name, game, category, price FROM supplier_products WHERE ${supplierRowWhere}`);
          activeSupplier = supRows;
        }
        if (activeSupplier.length > 0) {
          let prodRow = null;
          try {
            const { rows: pr } = await pool.query('SELECT id, name, game, price, digi_sku, price_mode, failover_max_cost FROM products WHERE id = $1 LIMIT 1', [row.product_id]);
            prodRow = pr[0] || null;
          } catch (err) {
            if (err?.code === '42703') {
              const { rows: pr } = await pool.query('SELECT id, name, game, price, digi_sku, price_mode FROM products WHERE id = $1 LIMIT 1', [row.product_id]);
              prodRow = pr[0] || null;
            }
          }
          if (prodRow) {
            const picked = pickBestFailover(
              { ...prodRow, digi_sku: row.digi_sku, price_mode: 'manual', price: Number(row.price) || prodRow.price },
              activeSupplier,
              { excludeSkus: new Set([row.digi_sku]), provider, effectivePrice: Number(row.price) || prodRow.price }
            );
            if (picked.candidate) {
              nextSku = picked.candidate.sku;
              switchedNote = `Auto-retry pesanan ${id} dialihkan ke SKU cadangan ${picked.candidate.sku} (modal Rp ${new Intl.NumberFormat('id-ID').format(picked.candidate.price)})`;
            }
          }
        }
      } catch {}
    }
    const claim = nextSku
      ? await pool.query(`UPDATE orders
          SET status = 'fulfillment_pending', digi_sku = $3, digi_retry_count = COALESCE(digi_retry_count, 0) + 1,
              digiflazz_claimed_at = now(), digi_next_retry_at = NULL, fulfillment_note = NULL, updated_at = now()
          WHERE id = $1 AND status = 'fulfillment_failed' AND paid_at IS NOT NULL AND refunded_at IS NULL
            AND digi_next_retry_at IS NOT NULL AND digi_next_retry_at <= now()
            AND COALESCE(digi_retry_count, 0) < $2
          RETURNING id, digi_sku, customer_no, price, digi_retry_count,
            (SELECT price FROM supplier_products WHERE sku = orders.digi_sku) AS cost`, [id, AUTO_RETRY_MAX, nextSku])
      : await pool.query(`UPDATE orders
          SET status = 'fulfillment_pending', digi_retry_count = COALESCE(digi_retry_count, 0) + 1,
              digiflazz_claimed_at = now(), digi_next_retry_at = NULL, fulfillment_note = NULL, updated_at = now()
          WHERE id = $1 AND status = 'fulfillment_failed' AND paid_at IS NOT NULL AND refunded_at IS NULL
            AND digi_next_retry_at IS NOT NULL AND digi_next_retry_at <= now()
            AND COALESCE(digi_retry_count, 0) < $2
          RETURNING id, digi_sku, customer_no, price, digi_retry_count,
            (SELECT price FROM supplier_products WHERE sku = orders.digi_sku) AS cost`, [id, AUTO_RETRY_MAX]);
    if (!claim.rows[0]) continue;
    if (switchedNote) sendTelegramAlert(fetchImpl, env, switchedNote);
    await submitDigi(pool, fetchImpl, env, claim.rows[0]);
    count += 1;
  }
  return count;
}

// ponytail: aturan voucher dijaga di server (kuota, masa berlaku, batas per akun, khusus pembeli baru, target kategori/game) - browser cuma menampilkan hasil hitungannya.
async function voucherFor(pool, code, ownerId, total, product = null) {
  if (!code) return null;
  const { rows } = await pool.query('SELECT code, label, kind, value, min_order, max_discount, quota, used, per_user, new_buyers_only, target_category, target_game, active, ends_at FROM vouchers WHERE code = $1', [code]);
  const voucher = rows[0];
  if (!voucher || !voucher.active) return { error: 'Kode voucher tidak dikenal atau sudah tidak aktif.' };
  if (voucher.ends_at && new Date(voucher.ends_at).getTime() < Date.now()) return { error: 'Voucher sudah kedaluwarsa.' };
  if (voucher.quota != null && voucher.used >= voucher.quota) return { error: 'Kuota voucher sudah habis.' };
  if (voucher.target_game) {
    const productGame = String(product?.game || '').trim().toUpperCase();
    const targetGame = String(voucher.target_game).trim().toUpperCase();
    if (productGame !== targetGame) return { error: `Voucher ini hanya berlaku untuk ${voucher.target_game}.` };
  } else if (voucher.target_category) {
    const productCategory = String(product?.category || '').trim().toLowerCase();
    const targetCategory = String(voucher.target_category).trim().toLowerCase();
    if (productCategory !== targetCategory) return { error: `Voucher ini hanya berlaku untuk kategori ${voucher.target_category}.` };
  }
  if (total < voucher.min_order) return { error: `Voucher berlaku mulai belanja Rp ${new Intl.NumberFormat('id-ID').format(voucher.min_order)}.` };
  const { rows: mine } = await pool.query('SELECT count(*)::int AS count FROM voucher_redemptions WHERE code = $1 AND owner_id = $2', [voucher.code, ownerId]);
  if (mine[0].count >= voucher.per_user) return { error: 'Anda sudah memakai voucher ini.' };
  if (voucher.new_buyers_only) {
    const { rows: buys } = await pool.query("SELECT count(*)::int AS count FROM orders WHERE owner_id = $1 AND status IN ('payment_paid','fulfillment_pending','fulfillment_failed','manual_review','fulfilled','refunded')", [ownerId]);
    if (buys[0].count > 0) return { error: 'Voucher ini khusus pembeli baru.' };
  }
  const discount = voucherDiscount(voucher, total);
  if (discount <= 0) return { error: 'Voucher tidak dapat digunakan untuk pesanan ini.' };
  if (product?.allow_voucher === false) return { error: 'Voucher tidak berlaku untuk produk promo ini.' };
  return { voucher, discount };
}
async function redeemVoucher(pool, voucher, orderId, ownerId, discount) {
  // ponytail: kunci baris voucher selama pemeriksaan dan pemakaian, supaya dua checkout paralel dengan kode yang sama
  // tidak dapat sama-sama lolos batas per akun atau syarat pembeli baru.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT code, quota, used, per_user, new_buyers_only, active, ends_at FROM vouchers WHERE code = $1 FOR UPDATE', [voucher.code]);
    const current = rows[0];
    const invalid = !current || !current.active || (current.quota != null && current.used >= current.quota) ||
      (current.ends_at && new Date(current.ends_at).getTime() < Date.now());
    if (invalid) { await client.query('ROLLBACK'); return false; }
    const { rows: mine } = await client.query('SELECT count(*)::int AS count FROM voucher_redemptions WHERE code = $1 AND owner_id = $2', [current.code, ownerId]);
    if (mine[0].count >= current.per_user) { await client.query('ROLLBACK'); return false; }
    if (current.new_buyers_only) {
      const { rows: buys } = await client.query("SELECT count(*)::int AS count FROM orders WHERE owner_id = $1 AND status IN ('payment_paid','fulfillment_pending','fulfillment_failed','manual_review','fulfilled','refunded')", [ownerId]);
      if (buys[0].count > 0) { await client.query('ROLLBACK'); return false; }
    }
    await client.query('UPDATE vouchers SET used = used + 1 WHERE code = $1', [current.code]);
    await client.query('INSERT INTO voucher_redemptions (order_id, code, owner_id, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (order_id) DO NOTHING', [orderId, current.code, ownerId, discount]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    client.release();
  }
}
// ponytail: pesanan yang gagal atau kedaluwarsa mengembalikan kuota agar pembeli tidak kehilangan vouchernya karena kesalahan di sisi kami.
async function releaseVoucher(pool, orderId) {
  const { rows } = await pool.query('DELETE FROM voucher_redemptions WHERE order_id = $1 RETURNING code', [orderId]);
  if (!rows[0]) return false;
  await pool.query('UPDATE vouchers SET used = GREATEST(used - 1, 0) WHERE code = $1', [rows[0].code]);
  return true;
}

// ponytail: kembalikan 'paid' bila siap dikirim, 'review' bila uang masuk setelah pesanan ditutup (jangan auto-kirim, admin yang putuskan).
async function markPaid(pool, orderId, grossAmount) {
  const paid = await pool.query(`UPDATE orders SET status = 'payment_paid', paid_at = COALESCE(paid_at, now()), updated_at = now()
    WHERE id = $1 AND price = $2 AND paid_at IS NULL AND status IN ('pending', 'manual_review') RETURNING id`, [orderId, grossAmount]);
  if (paid.rows[0]) return 'paid';
  // Settlement yang datang setelah expire/deny/cancel: dana pelanggan sudah masuk, jangan biarkan pesanan mati tanpa jejak.
  const late = await pool.query(`UPDATE orders SET status = 'manual_review', paid_at = COALESCE(paid_at, now()), updated_at = now(),
    fulfillment_note = COALESCE(fulfillment_note, 'Pembayaran masuk setelah pesanan ditutup. Periksa sebelum memproses.')
    WHERE id = $1 AND price = $2 AND paid_at IS NULL AND status = 'payment_failed' RETURNING id`, [orderId, grossAmount]);
  if (late.rows[0]) return 'review';
  const already = await pool.query('SELECT id FROM orders WHERE id = $1 AND price = $2 AND paid_at IS NOT NULL', [orderId, grossAmount]);
  return already.rows[0] ? 'already_paid' : false;
}

async function applyPaid(pool, fetchImpl, env, orderId, grossAmount) {
  const state = await markPaid(pool, orderId, grossAmount);
  if (!state) return false;
  if (state === 'already_paid') return true;
  if (state === 'review') {
    alertPayment(fetchImpl, env, orderId, 'Pembayaran masuk setelah pesanan ditutup', `gross=${grossAmount} status=payment_failed`);
    return true;
  }
  await claimAndFulfill(pool, fetchImpl, env, orderId);
  return true;
}

// ponytail: pembayaran yang kedaluwarsa, ditolak, atau dibatalkan menutup pesanan dan mengembalikan kuota voucher; satu tempat untuk webhook dan rekonsiliasi.
async function failPayment(pool, orderId, grossAmount) {
  const { rows } = await pool.query("UPDATE orders SET status = 'payment_failed', updated_at = now() WHERE id = $1 AND price = $2 AND status IN ('pending', 'manual_review') AND paid_at IS NULL RETURNING voucher_code", [orderId, grossAmount]);
  if (!rows[0]) return false;
  if (rows[0].voucher_code) await releaseVoucher(pool, orderId);
  return true;
}

// ponytail: Jaring pengaman saat notifikasi Midtrans tak sampai (tunnel mati, server sempat down): status ditarik langsung dari Midtrans
// tiap kali struk pesanan pending dibuka/di-poll. Best-effort: error apa pun dikembalikan sebagai status tersimpan agar struk tetap tampil.
export async function reconcilePending(pool, fetchImpl, env, order) {
  if (!['pending', 'payment_paid', 'fulfillment_pending', 'manual_review'].includes(order.status) || !ready(env)) return order;
  // ponytail: tarik status pihak ketiga maksimal sekali per 20 detik per pesanan; struk yang di-poll tidak boleh
  // menjadi jalan membanjiri API Midtrans/Digiflazz.
  if (order.updatedAt && Date.now() - new Date(order.updatedAt).getTime() < 20000) return order;
  const provider = order?.provider === 'sumopod' || order?.paymentDetail?.provider === 'sumopod' ? 'sumopod' : 'midtrans';
  if (provider === 'sumopod' && (order.status === 'pending' || order.status === 'manual_review')) {
    // ponytail: Sumopod tidak menyediakan tarik-status di sandbox; webhook adalah sumber utama.
    return order;
  }
  try {
    if (order.status === 'pending' || (order.status === 'manual_review' && !order.paidAt)) {
      const status = await externalJson(fetchImpl, `https://api.${env.MIDTRANS_ENV === 'production' ? '' : 'sandbox.'}midtrans.com/v2/${order.id}/status`, {
        method: 'GET', headers: { accept: 'application/json', authorization: `Basic ${Buffer.from(env.MIDTRANS_SERVER_KEY + ':').toString('base64')}` }
      });
      const statusCode = String(status?.status_code || '');
      if (status?.order_id && String(status.order_id) !== String(order.id)) return order;
      if (statusCode === '404') {
        const failed = await failPayment(pool, order.id, order.price);
        return failed ? { ...order, status: 'payment_failed' } : order;
      }
      if (statusCode !== '200') return order;
      const notice = String(status?.transaction_status || '');
      if (Number(status?.gross_amount) !== order.price) {
        alertPayment(fetchImpl, env, order.id, 'Nominal status Midtrans tidak cocok', `status=${notice || '-'} gross=${status?.gross_amount || '-'}`);
        return order;
      }
      if (paidStatus(status)) {
        if (!await applyPaid(pool, fetchImpl, env, order.id, Number(status.gross_amount))) return order;
      } else if (['expire', 'deny', 'cancel'].includes(notice)) {
        await failPayment(pool, order.id, Number(status.gross_amount));
      } else {
        // ponytail: capture dengan fraud challenge/deny bukan lunas; jangan pernah memicu pengiriman dari sini.
        if (notice === 'capture') console.error('[reconcile] capture belum lunas:', order.id, status?.fraud_status || '-');
        return order;
      }
      console.error('[reconcile] midtrans:', order.id, notice, 'diterapkan');
    } else if (order.status === 'payment_paid') {
      if (!await claimAndFulfill(pool, fetchImpl, env, order.id)) return order; // sudah diklaim; jangan kirim ulang
      console.error('[reconcile] fulfillment:', order.id, 'diklaim ulang');
    } else {
      // ponytail: ref_id yang sama = cek status, bukan transaksi baru; dibatasi sekali per menit supaya tidak membanjiri Digiflazz.
      const { rows } = await pool.query(`UPDATE orders SET digi_checked_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'fulfillment_pending' AND digiflazz_claimed_at < now() - interval '1 minute'
          AND (digi_checked_at IS NULL OR digi_checked_at < now() - interval '1 minute')
        RETURNING id, digi_sku, customer_no, price, digi_retry_count, (SELECT price FROM supplier_products WHERE sku = orders.digi_sku) AS cost`, [order.id]);
      if (!rows[0]) return order;
      await submitDigi(pool, fetchImpl, env, rows[0]);
      console.error('[reconcile] fulfillment:', order.id, 'diperiksa ulang ke Digiflazz');
    }
    const { rows } = await pool.query(`SELECT id, status, product_name AS "productName", price, user_id AS "userId", zone_id AS "zoneId", fulfillment_sn AS "sn", ${PAYMENT_DETAIL_COLUMNS} FROM orders WHERE id = $1`, [order.id]);
    return rows[0] || order;
  } catch (err) {
    console.error('[reconcile] status gagal:', order.id, err?.message || String(err));
    return order;
  }
}

// ponytail: pull Digiflazz hanya saat sinkron diminta; INSERT + DELETE memakai tanda synced_at yang sama supaya pembacaan konsisten.
// ponytail: harga produk mode 'auto' dihitung ulang dari modal + aturan kategori tiap katalog supplier disinkronkan,
// sehingga admin tidak perlu mengetik harga satu per satu; baris 'manual' tidak pernah disentuh.
async function repriceAutoProducts(pool, provider = 'midtrans') {
  const { rows } = await pool.query(`SELECT p.id, p.price, s.category, s.price AS cost FROM products p JOIN supplier_products s ON s.sku = p.digi_sku WHERE p.price_mode = 'auto'`);
  const changes = [];
  for (const row of rows) {
    const next = suggestPrice(Number(row.cost), row.category, undefined, provider);
    if (next == null || next === Number(row.price)) continue;
    changes.push({ sku: row.id, from: Number(row.price), to: next });
  }
  for (const change of changes) await pool.query('UPDATE products SET price = $2 WHERE id = $1', [change.sku, change.to]);
  return changes;
}

async function saveSupplierCatalog(pool, fetchImpl, env) {
  const items = await supplierList(env, fetchImpl);
  if (!items.length) throw error(502, 'Katalog supplier kosong; sinkron dibatalkan agar daftar lama tidak terhapus.');
  const syncedAt = new Date();
  const params = [syncedAt];
  const values = items.map(item => {
    const base = params.length + 1;
    params.push(item.id, item.name, item.game, item.category, item.variant, item.price);
    return `($${base}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $1)`;
  });
  await pool.query(`INSERT INTO supplier_products (sku, name, game, category, variant, price, synced_at) VALUES ${values.join(', ')}
    ON CONFLICT (sku) DO UPDATE SET name = EXCLUDED.name, game = EXCLUDED.game, category = EXCLUDED.category, variant = EXCLUDED.variant, price = EXCLUDED.price, synced_at = EXCLUDED.synced_at`, params);
  await pool.query('DELETE FROM supplier_products WHERE synced_at < $1', [syncedAt]);
  return { items, syncedAt };
}

async function reconcileCatalogFailovers(pool, activeItems, provider, fetchImpl, env) {
  let enabledRows = [];
  try {
    const res = await pool.query('SELECT id, name, game, price, digi_sku, price_mode, original_price, promo_ends_at, failover_max_cost FROM products WHERE enabled = true');
    enabledRows = res.rows || [];
  } catch (err) {
    if (err?.code === '42703') {
      try {
        const res = await pool.query('SELECT id, name, game, price, digi_sku, price_mode, original_price, promo_ends_at FROM products WHERE enabled = true');
        enabledRows = res.rows || [];
      } catch {
        return { switched: [], recovered: [] };
      }
    } else {
      return { switched: [], recovered: [] };
    }
  }
  if (!enabledRows.length) return { switched: [], recovered: [] };

  const activeBySku = new Map(activeItems.map((item) => [item.id, item]));
  const enabledIds = new Set(enabledRows.map((row) => row.id));
  const switched = [];
  const recovered = [];

  for (const row of enabledRows) {
    const currentSku = row.digi_sku || row.id;
    const effectivePrice = effectiveProductPricing(row).price;
    const currentItem = activeBySku.get(currentSku);
    const primaryItem = activeBySku.get(row.id);

    if (currentSku !== row.id && primaryItem) {
      const limit = maxSafeCost(row, { provider, prevCost: currentItem?.price ?? null, effectivePrice });
      if (primaryItem.price <= limit) {
        await pool.query('UPDATE products SET digi_sku = $2 WHERE id = $1', [row.id, row.id]);
        recovered.push({ id: row.id, name: row.name, game: row.game, from: currentSku, to: row.id, cost: primaryItem.price });
        continue;
      }
    }

    if (!currentItem) {
      const { candidate } = pickBestFailover(row, activeItems, {
        excludeSkus: new Set([currentSku]),
        enabledIds,
        provider,
        effectivePrice,
      });
      if (candidate) {
        await pool.query('UPDATE products SET digi_sku = $2 WHERE id = $1', [row.id, candidate.sku]);
        switched.push({ id: row.id, name: row.name, game: row.game, from: currentSku, to: candidate.sku, cost: candidate.price });
      }
    }
  }

  if (switched.length > 0) {
    const preview = switched.slice(0, 5).map((s) => `${s.game ? `${s.game} - ` : ''}${s.name} (${s.from} -> ${s.to}, modal Rp ${new Intl.NumberFormat('id-ID').format(s.cost)})`).join(', ');
    const extra = switched.length > 5 ? ` (+${switched.length - 5} lainnya)` : '';
    sendTelegramAlert(fetchImpl, env, `Auto-failover: ${switched.length} produk dialihkan ke SKU cadangan aktif: ${preview}${extra}`);
  }
  if (recovered.length > 0) {
    const preview = recovered.slice(0, 5).map((r) => `${r.game ? `${r.game} - ` : ''}${r.name} (kembali ke ${r.to})`).join(', ');
    const extra = recovered.length > 5 ? ` (+${recovered.length - 5} lainnya)` : '';
    sendTelegramAlert(fetchImpl, env, `SKU utama pulih: ${recovered.length} produk kembali ke SKU utama: ${preview}${extra}`);
  }
  return { switched, recovered };
}

export async function syncCatalogAndNotify(pool, fetchImpl, env) {
  if (!env.DIGIFLAZZ_USERNAME || !env.DIGIFLAZZ_API_KEY) return null;
  const { rows: beforeActive } = await pool.query(`SELECT p.id, p.name, p.game, p.digi_sku FROM products p JOIN supplier_products s ON s.sku = p.digi_sku WHERE p.enabled = true`);
  const { items, syncedAt } = await saveSupplierCatalog(pool, fetchImpl, env);
  const failover = await reconcileCatalogFailovers(pool, items, paymentProvider(env), fetchImpl, env);
  const repriced = await repriceAutoProducts(pool, paymentProvider(env));
  const activeIds = new Set(items.map((item) => item.id));
  const switchedIds = new Set(failover.switched.map((s) => s.id));
  const recoveredIds = new Set(failover.recovered.map((r) => r.id));
  const gone = beforeActive.filter((item) => !switchedIds.has(item.id) && !recoveredIds.has(item.id) && !activeIds.has(item.digi_sku || item.id));
  if (gone.length > 0) {
    const preview = gone.slice(0, 5).map((item) => `${item.game ? `${item.game} - ` : ''}${item.name || item.id}`).join(', ');
    const extra = gone.length > 5 ? ` (+${gone.length - 5} lainnya)` : '';
    sendTelegramAlert(fetchImpl, env, `${gone.length} produk aktif sedang gangguan/kosong di Digiflazz dan otomatis disembunyikan: ${preview}${extra}`);
  }
  return { items, syncedAt, repriced, gone, failover };
}

async function supplierList(env, fetchImpl) {
  if (!env.DIGIFLAZZ_USERNAME || !env.DIGIFLAZZ_API_KEY) throw error(503, 'Katalog supplier belum dikonfigurasi di server.');
  try { return await fetchSupplierCatalog(fetchImpl, env); } catch (err) {
    // ponytail: rc 83 = Digiflazz membatasi cek pricelist; pesannya dibedakan supaya admin tahu harus menunggu, bukan server rusak.
    if (err?.rc === '83') throw error(502, 'Digiflazz membatasi pemeriksaan katalog (beberapa kali dalam beberapa menit). Coba lagi nanti.');
    throw error(502, 'Katalog supplier belum dapat dimuat. Coba lagi nanti.');
  }
}

// ponytail: webhook Digiflazz ditandatangani HMAC-SHA1 atas body mentah, sehingga body dibaca sebagai teks terlebih dahulu, bukan JSON.
async function readRaw(req, limit = 16384) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw error(415, 'Gunakan JSON.');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > limit) throw error(413, 'Data terlalu besar.');
  }
  return text;
}

async function applyAsyncCheck(pool, { refId, sku, customerNo, status, nickname }) {
  const { rows: checks } = await pool.query("UPDATE account_check_logs SET status = $4, nickname = CASE WHEN $4 = 'success' THEN $5 ELSE nickname END, retry_at = CASE WHEN $4 = 'pending' THEN now() + interval '1 minute' ELSE retry_at END WHERE ref_id = $1 AND buyer_sku_code = $2 AND customer_no = $3 AND status IN ('pending', 'unknown') RETURNING game, user_id, zone_id, nickname, region, status", [refId, sku, customerNo, status, nickname]);
  if (checks[0]?.status === 'success' && checks[0].nickname) await pool.query('INSERT INTO account_checks (game, user_id, zone_id, nickname, region, checked_at) VALUES ($1,$2,$3,$4,$5, now()) ON CONFLICT (game, user_id, zone_id) DO UPDATE SET nickname = EXCLUDED.nickname, region = EXCLUDED.region, checked_at = now()', [checks[0].game, checks[0].user_id, checks[0].zone_id, checks[0].nickname, checks[0].region || '']);
  return checks[0] || null;
}

// ponytail: status ketika dana sudah masuk tetapi item belum terkirim; satu-satunya status yang boleh direfund.
const REFUNDABLE_STATUSES = ['payment_paid', 'fulfillment_pending', 'fulfillment_failed', 'manual_review'];
const refundableSql = `(${REFUNDABLE_STATUSES.map((status) => `'${status}'`).join(', ')})`;

// ponytail: notifikasi email best-effort - dikirim setelah perubahan status tersimpan; gagal kirim tidak pernah menahan atau menggagalkan pesanan.
function notifyOrder(pool, fetchImpl, env, event, orderId) {
  if (!mailReady(env)) return;
  void (async () => {
    try {
      const { rows } = await pool.query(`SELECT o.id, o.status, o.product_name AS "productName", o.price, o.discount, o.voucher_code AS "voucherCode", o.user_id AS "userId", o.zone_id AS "zoneId", o.fulfillment_sn AS "sn", o.refund_note AS "refundNote", COALESCE(o.contact_email, (SELECT email FROM auth.users WHERE id = o.owner_id)) AS email FROM orders o WHERE o.id = $1`, [orderId]);
      const order = rows[0];
      const message = order?.email ? orderEmail(event, order, env) : null;
      if (!message) return;
      const result = await sendOrderEmail(fetchImpl, env, order.email, message);
      if (!result.ok) console.error('[mail]', event, orderId, result.error || 'gagal terkirim');
    } catch (err) {
      console.error('[mail]', event, orderId, err?.message || String(err));
    }
  })();
}

const BALANCE_CACHE_MAX_AGE_MS = 30 * 60 * 1000;
let cachedBalance = { amount: null, updatedAt: 0, lowAlerted: false };

export function resetBalanceCache() {
  cachedBalance = { amount: null, updatedAt: 0, lowAlerted: false };
}

export function getCachedBalance() {
  if (cachedBalance.amount == null) return null;
  if (Date.now() - cachedBalance.updatedAt >= BALANCE_CACHE_MAX_AGE_MS) return null;
  return cachedBalance.amount;
}

export function setCachedBalance(amount, fetchImpl = fetch, env = process.env) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num < 0) return;
  cachedBalance.amount = num;
  cachedBalance.updatedAt = Date.now();
  const threshold = Number(env?.DIGIFLAZZ_LOW_BALANCE_RP ?? 100000);
  if (Number.isFinite(threshold) && threshold > 0) {
    if (num < threshold && !cachedBalance.lowAlerted) {
      cachedBalance.lowAlerted = true;
      sendTelegramAlert(fetchImpl, env, `Saldo Digiflazz menipis: Rp ${new Intl.NumberFormat('id-ID').format(num)} (di bawah ambang Rp ${new Intl.NumberFormat('id-ID').format(threshold)}). Segera isi deposit.`);
    } else if (num >= threshold) {
      cachedBalance.lowAlerted = false;
    }
  }
}

export async function fetchDigiflazzBalance(fetchImpl, env) {
  const username = String(env.DIGIFLAZZ_USERNAME || '').trim();
  const apiKey = String(env.DIGIFLAZZ_API_KEY || '').trim();
  if (!username || !apiKey) return null;
  const response = await externalJson(fetchImpl, 'https://api.digiflazz.com/v1/cek-saldo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: 'deposit', username, sign: createHash('md5').update(`${username}${apiKey}depo`).digest('hex') }),
  });
  const deposit = Number(response?.data?.deposit);
  if (Number.isFinite(deposit) && deposit >= 0) {
    setCachedBalance(deposit, fetchImpl, env);
    return deposit;
  }
  throw new Error(response?.data?.message || 'Saldo Digiflazz belum dapat dibaca.');
}

export async function handleTelegramCommand(fetchImpl, env, text) {
  const cmd = String(text || '').trim().toLowerCase().split(/\s+/)[0].replace(/@.+$/, '');
  if (cmd !== '/saldo' && cmd !== 'saldo') return { handled: false };
  try {
    const balance = await fetchDigiflazzBalance(fetchImpl, env);
    if (balance == null) {
      sendTelegramAlert(fetchImpl, env, 'Kredensial Digiflazz belum dikonfigurasi di server.');
      return { handled: true, balance: null };
    }
    sendTelegramAlert(fetchImpl, env, `Saldo Digiflazz saat ini: Rp ${new Intl.NumberFormat('id-ID').format(balance)}`);
    return { handled: true, balance };
  } catch (err) {
    sendTelegramAlert(fetchImpl, env, `Gagal cek saldo Digiflazz: ${err?.message || String(err)}`);
    return { handled: true, balance: null };
  }
}

function sendTelegramAlert(fetchImpl, env, text) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return;
  void fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `[Melonbyte] ${text}` }),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  }).then(async (res) => {
    if (!res.ok) console.error('[alert][telegram]', `HTTP ${res.status}`);
  }).catch((err) => console.error('[alert][telegram]', err?.message || String(err)));
}

// ponytail: kegagalan pembayaran yang butuh manusia harus meninggalkan jejak di log dan email support.
// Jangan pernah menaruh detail kartu/charge di sini; cukup nomor pesanan dan alasan operasional.
function alertPayment(fetchImpl, env, orderId, reason, detail = '') {
  const text = `${reason}${orderId ? ` · pesanan ${orderId}` : ''}${detail ? ` · ${detail}` : ''}`;
  console.error('[alert][pembayaran]', text);
  sendTelegramAlert(fetchImpl, env, text);
  const to = String(env.ALERT_EMAIL || env.SUPPORT_EMAIL || '').trim();
  if (!mailReady(env) || !to) return;
  void sendOrderEmail(fetchImpl, env, to, {
    subject: `[Melonbyte] ${reason}`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6"><p>${escapeHtml(text)}</p><p>Periksa dashboard Midtrans dan riwayat pesanan sebelum mengambil tindakan.</p></div>`,
  }).catch((err) => console.error('[alert][mail]', err?.message || String(err)));
}

// ponytail: nomor WhatsApp support opsional - kosong berarti tombol WA tidak ditampilkan, email tetap ada.
function whatsappLink(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (!digits) return null;
  const normalized = digits.startsWith('0') ? `62${digits.slice(1)}` : digits.startsWith('62') ? digits : `62${digits}`;
  return normalized.length >= 9 && normalized.length <= 15 ? `https://wa.me/${normalized}` : null;
}

function storeBaseUrl(env) {
  const configured = String(env.STORE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (env.NODE_ENV === 'production' || paymentEnvironment(env) === 'production') throw new Error('STORE_URL wajib diisi di production.');
  return 'http://localhost:5173';
}

let cachedIndexTemplate = { file: '', mtimeMs: 0, html: '' };

async function loadIndexTemplate() {
  const candidates = [resolve(process.cwd(), 'dist/index.html'), resolve(process.cwd(), 'index.html')];
  for (const file of candidates) {
    try {
      const info = await stat(file);
      if (cachedIndexTemplate.file === file && cachedIndexTemplate.mtimeMs === info.mtimeMs && cachedIndexTemplate.html) {
        return cachedIndexTemplate.html;
      }
      const html = await readFile(file, 'utf8');
      cachedIndexTemplate = { file, mtimeMs: info.mtimeMs, html };
      return html;
    } catch {}
  }
  return null;
}

export function createHandler({ pool, fetchImpl = fetch, env = process.env, checkReportWaitMs = 15000, indexHtml = null }) {
  const storeUrl = storeBaseUrl(env);
  const checkWaiters = new Map();
  const addCheckWaiter = (id, listener) => {
    let set = checkWaiters.get(id);
    if (!set) { set = new Set(); checkWaiters.set(id, set); }
    set.add(listener);
  };
  const removeCheckWaiter = (id, listener) => {
    const set = checkWaiters.get(id);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) checkWaiters.delete(id);
  };
  const notifyCheckWaiters = (id, outcome) => {
    const set = checkWaiters.get(id);
    if (!set) return;
    for (const listener of [...set]) listener(outcome);
  };
  const applyAndNotifyCheck = async (entry) => {
    const updated = await applyAsyncCheck(pool, entry);
    if (updated && (updated.status === 'success' || updated.status === 'failed')) {
      notifyCheckWaiters(entry.refId, { status: updated.status, nickname: updated.nickname || '', region: updated.region || '' });
    }
    return updated;
  };
  // ponytail: Pembatas percobaan per IP untuk endpoint yang mudah disalahgunakan. Batas dapat diubah lewat env.
  const limit = (name, fallback, windowMs) => createRateLimiter({ windowMs, max: Number(env[`RATE_LIMIT_${name}_MAX`]) > 0 ? Number(env[`RATE_LIMIT_${name}_MAX`]) : fallback });
  const limits = {
    global: limit('GLOBAL', 300, 60 * 1000),
    webhook: limit('WEBHOOK', 600, 60 * 1000),
    login: limit('LOGIN', 10, 15 * 60 * 1000),
    checkout: limit('CHECKOUT', 20, 10 * 60 * 1000),
    checkAccount: limit('CHECKACCOUNT', 30, 10 * 60 * 1000),
    checkAccountStatus: limit('CHECKACCOUNT_STATUS', 60, 60 * 1000),
    voucher: limit('VOUCHER', 30, 10 * 60 * 1000),
    deletion: limit('DELETION', 3, 60 * 60 * 1000),
  };
  const limitsOff = env.RATE_LIMIT_DISABLED === '1';
  if (env.NODE_ENV === 'production' && limitsOff) throw Error('RATE_LIMIT_DISABLED tidak boleh aktif di production.');
  return async (req, res) => {
    const guard = (name) => {
      if (limitsOff) return;
      const result = limits[name].check(`${name}:${clientIp(req)}`);
      if (result.allowed) return;
      res.setHeader('Retry-After', String(result.retryAfterSec));
      throw error(429, 'Terlalu banyak percobaan dari jaringan ini. Tunggu sebentar, lalu coba lagi.');
    };
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      guard(path.startsWith('/api/webhooks/') ? 'webhook' : 'global');
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/sitemap.xml') {
        const { rows } = await pool.query(
          `SELECT DISTINCT p.game FROM products p
           JOIN supplier_products s ON s.sku = p.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products)
           WHERE p.enabled = true AND p.price > 0 AND p.game <> ''
           ORDER BY p.game`
        );
        const pages = ['/', '/katalog', '/syarat', '/privasi', '/kontak', ...rows.map((row) => `/game/${encodeURIComponent(row.game)}`)];
        const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map((page) => `<url><loc>${escapeHtml(storeUrl + page)}</loc></url>`).join('')}</urlset>`;
        return sendXml(res, 200, xml);
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && isPublicSeoPath(path)) {
        const template = indexHtml || await loadIndexTemplate();
        if (!template) return send(res, 404, { error: 'Halaman tidak ditemukan.' });
        const gameRaw = decodeGameFromPath(path);
        let game = gameRaw;
        let products = [];
        if (gameRaw) {
          try {
            const { rows } = await pool.query(
              `SELECT p.name, p.price, p.game FROM products p
               JOIN supplier_products s ON s.sku = p.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products)
               WHERE p.enabled = true AND lower(p.game) = lower($1)
               ORDER BY p.price ASC LIMIT 30`,
              [gameRaw]
            );
            products = rows;
            if (rows[0]?.game) game = rows[0].game;
          } catch {}
        }
        const html = renderSeoHtml(template, {
          path,
          storeUrl,
          game,
          products,
          sameAs: parseSameAs(env.SOCIAL_SAME_AS),
        });
        const buf = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        });
        return res.end(req.method === 'HEAD' ? undefined : buf);
      }
      // ponytail: titik kesehatan untuk pemantauan uptime, memastikan API dan basis data benar-benar hidup.
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/api/health') {
        try {
          await pool.query('SELECT 1');
          return send(res, 200, { ok: true, db: 'ok', time: new Date().toISOString() });
        } catch {
          return send(res, 503, { ok: false, db: 'error' });
        }
      }
      if (req.method === 'GET' && path.startsWith('/api/brand-logos/')) {
        const slug = path.slice('/api/brand-logos/'.length);
        if (!/^[a-z0-9-]{1,80}$/.test(slug)) return send(res, 404, { error: 'Logo tidak ditemukan.' });
        try {
          const { rows } = await pool.query('SELECT content_type, image_data FROM brand_logos WHERE slug = $1 LIMIT 1', [slug]);
          if (!rows.length || !rows[0].image_data) return send(res, 404, { error: 'Logo tidak ditemukan.' });
          const buf = Buffer.isBuffer(rows[0].image_data) ? rows[0].image_data : Buffer.from(rows[0].image_data);
          res.writeHead(200, {
            'content-type': rows[0].content_type || 'image/webp',
            'content-length': buf.length,
            'cache-control': 'public, max-age=86400',
            'x-content-type-options': 'nosniff',
          });
          return res.end(buf);
        } catch (err) {
          if (err?.code === '42P01') return send(res, 404, { error: 'Logo tidak ditemukan.' });
          throw err;
        }
      }
      if (req.method === 'GET' && path === '/api/products') {
        // ponytail: katalog tetap publik; token admin hanya dipakai untuk mengembalikan harga modal.
        // ?harga=user hanya mengubah tampilan untuk admin; checkout tetap memakai harga modal.
        let ownerId = null;
        if (req.headers.authorization) {
          try { ownerId = await authenticatedOwner(req, fetchImpl, env); } catch {}
        }
        const { rows } = await pool.query(`SELECT p.id, p.name, p.game, p.price, p.original_price AS "originalPrice", p.promo_ends_at, p.allow_voucher AS "allowVoucher", p.once_per_account AS "oncePerAccount", p.new_buyers_only AS "newBuyersOnly", p.customer_format AS "format", p.gangguan, s.category, s.price AS admin_cost,
          EXISTS(SELECT 1 FROM admin_users a WHERE a.user_id = $1) AS admin FROM products p
          JOIN supplier_products s ON s.sku = p.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products)
          WHERE p.enabled = true AND s.category <> '' ORDER BY p.game, p.id`, [ownerId]);
        const userView = new URL(req.url, 'http://localhost').searchParams.get('harga') === 'user';
        const brandLogos = await loadBrandLogoMap(pool);
        return send(res, 200, {
          products: rows.map(({ gangguan, admin, admin_cost, originalPrice, promo_ends_at, allowVoucher, oncePerAccount, newBuyersOnly, ...p }) => {
            const pricing = effectiveProductPricing({ price: p.price, original_price: originalPrice, promo_ends_at });
            const price = userView ? pricing.price : modalAdmin({ admin, admin_cost }, pricing.price);
            return {
              ...p, id: String(p.id), price, category: String(p.category || ''), checkable: Boolean(checkableGame(p.game)),
              ...(pricing.originalPrice != null && pricing.originalPrice > price ? { originalPrice: pricing.originalPrice } : {}),
              ...(pricing.promoEndsAt && pricing.originalPrice != null && pricing.originalPrice > price ? { promoEndsAt: pricing.promoEndsAt } : {}),
              ...(allowVoucher === false ? { allowVoucher: false } : {}),
              ...(oncePerAccount === true ? { oncePerAccount: true } : {}),
              ...(newBuyersOnly === true ? { newBuyersOnly: true } : {}),
              ...(gangguan === true ? { gangguan: true } : {}),
            };
          }),
          checkoutAvailable: checkoutReady(env), checkAvailable: checkReady(env),
          ...(paymentProvider(env) === 'sumopod' ? { paymentProvider: 'sumopod' } : {}),
          ...(Object.keys(brandLogos).length ? { brandLogos } : {}),
        });
      }
      // ponytail: kontak dukungan dibaca dari env agar dapat diganti tanpa menyentuh kode.
      if (req.method === 'GET' && path === '/api/contact') {
        const whatsapp = whatsappLink(env.SUPPORT_WHATSAPP);
        const email = String(env.SUPPORT_EMAIL || 'halo@melonbyte.id').trim();
        return send(res, 200, { email, whatsapp, whatsappLabel: whatsapp ? `+${whatsapp.split('/').pop()}` : null });
      }
      if (req.method === 'GET' && path === '/api/vouchers/active') {
        const { rows } = await pool.query(`SELECT code, label, kind, value, min_order, max_discount, quota, used, per_user, new_buyers_only, target_category, target_game, ends_at
          FROM vouchers
          WHERE active = true AND is_public = true AND (ends_at IS NULL OR ends_at > now()) AND (quota IS NULL OR used < quota)
          ORDER BY created_at DESC, code ASC
          LIMIT 5`);
        return send(res, 200, {
          vouchers: rows.map((row) => ({
            code: row.code,
            label: row.label,
            kind: row.kind,
            value: row.value,
            minOrder: row.min_order,
            maxDiscount: row.max_discount,
            remaining: row.quota == null ? null : Math.max(0, row.quota - row.used),
            perUser: row.per_user,
            newBuyersOnly: row.new_buyers_only,
            targetCategory: row.target_category ?? null,
            targetGame: row.target_game ?? null,
            endsAt: row.ends_at ? new Date(row.ends_at).toISOString() : null,
          })),
        });
      }
      if (req.method === 'GET' && path === '/api/me') {
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        const { rows } = await pool.query('SELECT user_id FROM admin_users WHERE user_id = $1', [ownerId]);
        return send(res, 200, { role: rows[0] ? 'admin' : 'buyer' });
      }
      if (req.method === 'GET' && path === '/api/admin/sales') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const requestedDays = Number(new URL(req.url, 'http://localhost').searchParams.get('days'));
        const days = requestedDays === 7 ? 7 : 30;
        const { rows } = await pool.query(`WITH days AS (
          SELECT generate_series((now() AT TIME ZONE 'Asia/Jakarta')::date - ($1::int - 1), (now() AT TIME ZONE 'Asia/Jakarta')::date, interval '1 day')::date AS day
        ), movements AS (
          SELECT (paid_at AT TIME ZONE 'Asia/Jakarta')::date AS day, SUM(price)::bigint AS paid, 0::bigint AS refunded, COUNT(*)::int AS paid_count, 0::int AS refund_count
          FROM orders
          WHERE payment_environment = $2 AND paid_at >= (((now() AT TIME ZONE 'Asia/Jakarta')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Asia/Jakarta')
            AND paid_at < (((now() AT TIME ZONE 'Asia/Jakarta')::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta')
            AND status IN ('payment_paid', 'fulfillment_pending', 'fulfilled', 'fulfillment_failed', 'manual_review', 'refunded')
          GROUP BY 1
          UNION ALL
          SELECT (refunded_at AT TIME ZONE 'Asia/Jakarta')::date AS day, 0::bigint AS paid, SUM(price)::bigint AS refunded, 0::int AS paid_count, COUNT(*)::int AS refund_count
          FROM orders
          WHERE status = 'refunded' AND payment_environment = $2 AND refunded_at >= (((now() AT TIME ZONE 'Asia/Jakarta')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Asia/Jakarta')
            AND refunded_at < (((now() AT TIME ZONE 'Asia/Jakarta')::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta')
          GROUP BY 1
        ), daily AS (
          SELECT days.day, COALESCE(SUM(movements.paid), 0)::bigint AS paid, COALESCE(SUM(movements.refunded), 0)::bigint AS refunded, COALESCE(SUM(movements.paid_count), 0)::int AS paid_count, COALESCE(SUM(movements.refund_count), 0)::int AS refund_count
          FROM days LEFT JOIN movements USING (day) GROUP BY days.day
        ), current_orders AS (
          SELECT COUNT(*) FILTER (WHERE status = 'pending' OR (status = 'manual_review' AND paid_at IS NULL))::int AS pending_payments, COUNT(*) FILTER (WHERE status IN ('payment_paid', 'fulfillment_pending', 'fulfillment_failed') OR (status = 'manual_review' AND paid_at IS NOT NULL))::int AS pending_fulfillment FROM orders WHERE payment_environment = $2
        )
        SELECT to_char(daily.day, 'YYYY-MM-DD') AS date, daily.paid, daily.refunded, daily.paid_count AS "paidCount", daily.refund_count AS "refundCount", current_orders.pending_payments AS "pendingPayments", current_orders.pending_fulfillment AS "pendingFulfillment"
        FROM daily CROSS JOIN current_orders ORDER BY daily.day`, [days, paymentEnvironment(env)]);
        const daily = rows.map(row => ({ date: row.date, paid: Number(row.paid), refunded: Number(row.refunded), paidCount: Number(row.paidCount), refundCount: Number(row.refundCount) }));
        return send(res, 200, { days, environment: paymentEnvironment(env), daily, pendingPayments: Number(rows[0]?.pendingPayments || 0), pendingFulfillment: Number(rows[0]?.pendingFulfillment || 0) });
      }
      if (req.method === 'GET' && path === '/api/admin/orders') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const { rows } = await pool.query('SELECT id, status, product_name AS "productName", price, owner_id AS "ownerId", created_at AS "createdAt", contact_phone AS "contactPhone", COALESCE(contact_email, (SELECT email FROM auth.users WHERE id = orders.owner_id)) AS "contactEmail" FROM orders ORDER BY created_at DESC, id DESC LIMIT 100');
        return send(res, 200, { orders: rows });
      }
      if (req.method === 'GET' && /^\/api\/admin\/orders\/[^/]+$/.test(path)) {
        const adminId = await authenticatedAdmin(req, pool, fetchImpl, env);
        const id = path.slice('/api/admin/orders/'.length);
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        const { rows } = await pool.query(`SELECT id, owner_id AS "ownerId", status, product_name AS "productName", price, discount, voucher_code AS "voucherCode", user_id AS "userId", zone_id AS "zoneId", fulfillment_sn AS "sn", fulfillment_note AS "fulfillmentNote", refund_note AS "refundNote", refunded_at AS "refundedAt", digi_next_retry_at AS "digiNextRetryAt", ${PAYMENT_DETAIL_COLUMNS}, (SELECT score FROM order_ratings WHERE order_id = orders.id) AS "ratingScore", (SELECT note FROM order_ratings WHERE order_id = orders.id) AS "ratingNote" FROM orders WHERE id = $1`, [id]);
        if (!rows[0]) throw error(404, 'Pesanan tidak ditemukan.');
        const readOnly = rows[0].ownerId !== adminId;
        const order = await reconcilePending(pool, fetchImpl, env, rows[0]);
        return send(res, 200, { order: { ...order, ownerId: undefined, digiNextRetryAt: undefined, readOnly } });
      }
      if (req.method === 'POST' && /^\/api\/admin\/orders\/[^/]+\/retry-fulfillment$/.test(path)) {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const id = path.split('/')[4];
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        // ponytail: hanya pesanan yang sudah dibayar dan gagal kirim. Reset klaim supaya claimAndFulfill bisa jalan lagi;
        // manual_review sengaja tidak ikut karena hasil Digiflazz-nya belum pasti.
        const { rows } = await pool.query(`UPDATE orders SET status = 'payment_paid', digiflazz_claimed_at = NULL, fulfillment_note = NULL, digi_next_retry_at = NULL, digi_retry_count = COALESCE(digi_retry_count, 0) + 1, updated_at = now()
          WHERE id = $1 AND status = 'fulfillment_failed' AND paid_at IS NOT NULL RETURNING id`, [id]);
        if (!rows[0]) throw error(409, 'Hanya pesanan gagal kirim yang bisa dicoba ulang.');
        await claimAndFulfill(pool, fetchImpl, env, id);
        const { rows: after } = await pool.query('SELECT status, fulfillment_sn AS "sn", fulfillment_note AS "note" FROM orders WHERE id = $1', [id]);
        return send(res, 200, after[0]);
      }
      if (req.method === 'GET' && path === '/api/admin/supplier-products') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const { rows: catalogRows } = await pool.query(`SELECT sku, name, game, category, variant, price, synced_at FROM supplier_products WHERE ${supplierRowWhere}`);
        const catalog = catalogRows.map(row => ({ id: row.sku, name: row.name, game: row.game, category: row.category, variant: row.variant, price: Number(row.price) }));
        const syncedAt = catalogRows.length ? new Date(Math.max(...catalogRows.map(row => new Date(row.synced_at).getTime()))) : null;
        let rows;
        try {
          ({ rows } = await pool.query('SELECT id, name, game, price, enabled, price_mode, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, digi_sku, failover_max_cost FROM products'));
        } catch (err) {
          if (err?.code === '42703') {
            ({ rows } = await pool.query('SELECT id, name, game, price, enabled, price_mode, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, digi_sku FROM products'));
          } else throw err;
        }
        const saved = new Map(rows.map(row => [row.id, row]));
        const enabledIds = new Set(rows.filter(r => r.enabled).map(r => r.id));
        const q = (new URL(req.url, 'http://localhost').searchParams.get('q') || '').trim().toLowerCase();
        const match = (name, game, sku) => !q || name.toLowerCase().includes(q) || game.toLowerCase().includes(q) || sku.toLowerCase().includes(q);
        const products = catalog.filter(item => match(item.name, item.game, item.id)).map(item => {
          const row = saved.get(item.id);
          const backups = findBackupCandidates({ id: item.id, digi_sku: row?.digi_sku || item.id, name: item.name, game: item.game, category: item.category }, catalog, { enabledIds });
          return {
            sku: item.id, name: item.name, game: item.game, category: item.category, variant: item.variant, cost: item.price,
            supported: Boolean(formatFor(item.game, item.category)),
            price: row?.price ?? null,
            ...(row?.original_price != null ? { originalPrice: row.original_price } : {}),
            ...(row?.promo_ends_at ? { promoEndsAt: new Date(row.promo_ends_at).toISOString() } : {}),
            ...(row?.allow_voucher === false ? { allowVoucher: false } : {}),
            ...(row?.once_per_account === true ? { oncePerAccount: true } : {}),
            ...(row?.new_buyers_only === true ? { newBuyersOnly: true } : {}),
            ...(row?.failover_max_cost != null ? { failoverMaxCost: row.failover_max_cost } : {}),
            ...(row?.digi_sku && row.digi_sku !== item.id ? { activeDigiSku: row.digi_sku } : {}),
            ...(backups.length > 0 ? { backupCount: backups.length } : {}),
            enabled: row?.enabled ?? false,
            priceMode: row?.price_mode === 'manual' ? 'manual' : 'auto',
          };
        });
        const brandLogos = await loadBrandLogoMap(pool);
        return send(res, 200, { products, catalogFetchedAt: syncedAt ? syncedAt.toISOString() : null, catalogStale: !syncedAt || Date.now() - syncedAt.getTime() > 6 * 60 * 60 * 1000, brandLogos });
      }
      if (req.method === 'POST' && path === '/api/admin/supplier-products/sync') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const { items, syncedAt } = await saveSupplierCatalog(pool, fetchImpl, env);
        const failover = await reconcileCatalogFailovers(pool, items, paymentProvider(env), fetchImpl, env);
        const repriced = await repriceAutoProducts(pool, paymentProvider(env));
        return send(res, 200, {
          synced: items.length,
          catalogFetchedAt: syncedAt.toISOString(),
          autoPriced: repriced.length,
          priceChanges: repriced.slice(0, 5),
          ...(failover.switched.length ? { failoverSwitched: failover.switched.length } : {}),
          ...(failover.recovered.length ? { failoverRecovered: failover.recovered.length } : {}),
        });
      }
      if (req.method === 'POST' && path === '/api/admin/products/reprice') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        const provider = body?.provider;
        if (provider !== 'midtrans' && provider !== 'sumopod') throw error(400, 'Mode biaya pembayaran tidak valid.');
        const repriced = await repriceAutoProducts(pool, provider);
        return send(res, 200, { provider, autoPriced: repriced.length, priceChanges: repriced.slice(0, 5) });
      }
      // ponytail: ikon game diambil ulang dari App Store agar tidak ketinggalan saat ada kolaborasi atau ulang tahun.
      if (req.method === 'POST' && path === '/api/admin/game-icons/refresh') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const icons = await refreshGameIcons({ fetchImpl, folders: ['public/logo/game', 'dist/logo/game'] });
        let activeBrands = [];
        try {
          const { rows } = await pool.query(`SELECT DISTINCT game FROM supplier_products WHERE ${supplierRowWhere}`);
          activeBrands = rows.map((r) => r.game).filter(Boolean);
        } catch {}
        const brandIcons = await refreshCatalogBrandIcons({ pool, fetchImpl, activeBrands });
        const allIcons = [...icons, ...brandIcons];
        const brandLogos = await loadBrandLogoMap(pool);
        return send(res, 200, { ok: allIcons.every((item) => item.ok), icons: allIcons, brandLogos });
      }
      if (req.method === 'PUT' && path === '/api/admin/brand-logos') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        let body;
        try { body = await readJson(req, 65536); } catch (err) { throw err.status ? err : error(400, err.message); }
        const brand = String(body?.brand || '').trim();
        if (!brand || brand.length > 80) throw error(400, 'Nama merek tidak valid.');
        const brandKey = brand.toLowerCase();
        const slug = brandKey.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
        if (!slug) throw error(400, 'Slug merek tidak valid.');
        const match = String(body?.dataUrl || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) throw error(400, 'Format gambar harus JPEG, PNG, atau WebP.');
        const buf = Buffer.from(match[2], 'base64');
        if (buf.length < 100 || buf.length > 48000) throw error(400, 'Ukuran gambar harus antara 100 byte dan 48 KB.');
        const detected = detectImageType(buf);
        if (!detected || detected !== match[1]) throw error(400, 'Isi berkas bukan gambar yang valid.');
        const { rows } = await pool.query(
          `INSERT INTO brand_logos (brand_key, slug, content_type, image_data, source, updated_at)
           VALUES ($1, $2, $3, $4, 'upload', now())
           ON CONFLICT (brand_key) DO UPDATE SET
             slug = EXCLUDED.slug,
             content_type = EXCLUDED.content_type,
             image_data = EXCLUDED.image_data,
             source = 'upload',
             updated_at = now()
           RETURNING EXTRACT(EPOCH FROM updated_at)::bigint AS v`,
          [brandKey, slug, detected, buf]
        );
        const v = rows[0]?.v || Math.floor(Date.now() / 1000);
        return send(res, 200, { ok: true, brandKey, slug, src: `/api/brand-logos/${slug}?v=${v}`, source: 'upload' });
      }
      if (req.method === 'DELETE' && path.startsWith('/api/admin/brand-logos/')) {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const slug = path.slice('/api/admin/brand-logos/'.length);
        if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw error(400, 'Slug logo tidak valid.');
        await pool.query('DELETE FROM brand_logos WHERE slug = $1', [slug]);
        return send(res, 200, { ok: true, slug });
      }
      if (req.method === 'PUT' && path.startsWith('/api/admin/products/')) {
        const sku = path.slice('/api/admin/products/'.length);
        await authenticatedAdmin(req, pool, fetchImpl, env);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(sku)) throw error(404, 'Produk tidak ditemukan.');
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        const { price, enabled, priceMode, originalPrice, promoEndsAt, allowVoucher, oncePerAccount, newBuyersOnly, failoverMaxCost } = body ?? {};
        if (!Number.isSafeInteger(price) || price < 1 || price > 100000000) throw error(400, 'Harga jual tidak valid.');
        if (typeof enabled !== 'boolean') throw error(400, 'Status produk tidak valid.');
        if (priceMode != null && priceMode !== 'auto' && priceMode !== 'manual') throw error(400, 'Mode harga tidak valid.');
        const origPrice = originalPrice == null || originalPrice === '' ? null : Number(originalPrice);
        if (origPrice != null && (!Number.isSafeInteger(origPrice) || origPrice < 1 || origPrice > 100000000)) throw error(400, 'Harga coret tidak valid.');
        const maxFailoverCost = failoverMaxCost == null || failoverMaxCost === '' ? null : Number(failoverMaxCost);
        if (maxFailoverCost != null && (!Number.isSafeInteger(maxFailoverCost) || maxFailoverCost < 1 || maxFailoverCost > 100000000)) throw error(400, 'Batas modal failover tidak valid.');
        const promoEnds = promoEndsAt == null || promoEndsAt === '' ? null : new Date(promoEndsAt);
        if (promoEnds != null && Number.isNaN(promoEnds.getTime())) throw error(400, 'Waktu berakhir promo tidak valid.');
        const promoEndsIso = promoEnds ? promoEnds.toISOString() : null;
        const voucherAllowed = allowVoucher !== false;
        const onceLimit = oncePerAccount === true;
        const newBuyersLimit = newBuyersOnly === true;
        const mode = priceMode === 'manual' ? 'manual' : 'auto';
        // ponytail: katalog dibaca dari tabel sinkron; SKU baru yang belum tersinkron tetap ditolak sampai sinkron berikutnya.
        const { rows: supplierRows } = await pool.query(`SELECT name, game, category, variant, price FROM supplier_products WHERE sku = $1 AND ${supplierRowWhere}`, [sku]);
        const item = supplierRows[0];
        if (!item && enabled) throw error(409, 'SKU tidak ada di katalog supplier aktif.');
        if (item && enabled && !formatFor(item.game, item.category)) throw error(422, 'Format tujuan produk ini belum didukung checkout.');
        let rows;
        try {
          ({ rows } = item
            ? await pool.query(`INSERT INTO products (id, name, game, price, digi_sku, customer_format, enabled, price_mode, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, failover_max_cost) VALUES ($1, $2, $3, $4, $1, $6, $5, $7, $8, $9, $10, $11, $12, $13)
              ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, game = EXCLUDED.game, price = EXCLUDED.price, digi_sku = EXCLUDED.digi_sku, enabled = EXCLUDED.enabled, price_mode = EXCLUDED.price_mode, original_price = EXCLUDED.original_price, promo_ends_at = EXCLUDED.promo_ends_at, allow_voucher = EXCLUDED.allow_voucher, once_per_account = EXCLUDED.once_per_account, new_buyers_only = EXCLUDED.new_buyers_only, failover_max_cost = EXCLUDED.failover_max_cost
              RETURNING id, name, game, price, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, failover_max_cost, enabled, price_mode, gangguan`, [sku, item.name, item.game, price, enabled, formatFor(item.game, item.category), mode, origPrice, promoEndsIso, voucherAllowed, onceLimit, newBuyersLimit, maxFailoverCost])
            : await pool.query('UPDATE products SET price = $2, enabled = false, price_mode = $3, original_price = $4, promo_ends_at = $5, allow_voucher = $6, once_per_account = $7, new_buyers_only = $8, failover_max_cost = $9 WHERE id = $1 RETURNING id, name, game, price, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, failover_max_cost, enabled, price_mode, gangguan', [sku, price, mode, origPrice, promoEndsIso, voucherAllowed, onceLimit, newBuyersLimit, maxFailoverCost]));
        } catch (err) {
          if (err?.code === '42703') {
            ({ rows } = item
              ? await pool.query(`INSERT INTO products (id, name, game, price, digi_sku, customer_format, enabled, price_mode, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only) VALUES ($1, $2, $3, $4, $1, $6, $5, $7, $8, $9, $10, $11, $12)
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, game = EXCLUDED.game, price = EXCLUDED.price, digi_sku = EXCLUDED.digi_sku, enabled = EXCLUDED.enabled, price_mode = EXCLUDED.price_mode, original_price = EXCLUDED.original_price, promo_ends_at = EXCLUDED.promo_ends_at, allow_voucher = EXCLUDED.allow_voucher, once_per_account = EXCLUDED.once_per_account, new_buyers_only = EXCLUDED.new_buyers_only
                RETURNING id, name, game, price, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, enabled, price_mode, gangguan`, [sku, item.name, item.game, price, enabled, formatFor(item.game, item.category), mode, origPrice, promoEndsIso, voucherAllowed, onceLimit, newBuyersLimit])
              : await pool.query('UPDATE products SET price = $2, enabled = false, price_mode = $3, original_price = $4, promo_ends_at = $5, allow_voucher = $6, once_per_account = $7, new_buyers_only = $8 WHERE id = $1 RETURNING id, name, game, price, original_price, promo_ends_at, allow_voucher, once_per_account, new_buyers_only, enabled, price_mode, gangguan', [sku, price, mode, origPrice, promoEndsIso, voucherAllowed, onceLimit, newBuyersLimit]));
          } else throw err;
        }
        if (!rows[0]) throw error(404, 'Produk tidak ditemukan.');
        return send(res, 200, { product: {
          sku: rows[0].id, name: rows[0].name, game: rows[0].game, category: item?.category ?? null, variant: item?.variant ?? null, cost: item?.price ?? null,
          supported: Boolean(formatFor(item ? item.game : rows[0].game, item?.category ?? null)),
          missing: !item, price: rows[0].price, ...(rows[0].original_price != null ? { originalPrice: rows[0].original_price } : {}), ...(rows[0].promo_ends_at ? { promoEndsAt: new Date(rows[0].promo_ends_at).toISOString() } : {}), ...(rows[0].allow_voucher === false ? { allowVoucher: false } : {}), ...(rows[0].once_per_account === true ? { oncePerAccount: true } : {}), ...(rows[0].new_buyers_only === true ? { newBuyersOnly: true } : {}), ...(rows[0].failover_max_cost != null ? { failoverMaxCost: rows[0].failover_max_cost } : {}), enabled: rows[0].enabled, priceMode: rows[0].price_mode === 'manual' ? 'manual' : 'auto', ...(rows[0].gangguan === true ? { gangguan: true } : {}),
        } });
      }
      if (path === '/api/admin/vouchers' || path.startsWith('/api/admin/vouchers/')) {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const list = async () => {
          const { rows } = await pool.query('SELECT code, label, kind, value, min_order, max_discount, quota, used, per_user, new_buyers_only, target_category, target_game, is_public, active, ends_at FROM vouchers ORDER BY created_at DESC, code ASC');
          return rows.map(row => ({ code: row.code, label: row.label, kind: row.kind, value: row.value, minOrder: row.min_order, maxDiscount: row.max_discount, quota: row.quota, used: row.used, perUser: row.per_user, newBuyersOnly: row.new_buyers_only, targetCategory: row.target_category ?? null, targetGame: row.target_game ?? null, isPublic: row.is_public === true, active: row.active, endsAt: row.ends_at ? new Date(row.ends_at).toISOString() : null }));
        };
        if (req.method === 'GET' && path === '/api/admin/vouchers') return send(res, 200, { vouchers: await list() });
        if (req.method === 'POST' && path === '/api/admin/vouchers') {
          let body;
          try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
          const code = String(body?.code || '').trim().toUpperCase();
          const kind = body?.kind === 'percent' ? 'percent' : 'fixed';
          const value = Number(body?.value);
          const minOrder = Number(body?.minOrder ?? 0);
          const maxDiscount = kind === 'percent' && body?.maxDiscount != null && body?.maxDiscount !== '' ? Number(body.maxDiscount) : null;
          const quota = body?.quota == null || body?.quota === '' ? null : Number(body.quota);
          const perUser = Number(body?.perUser ?? 1);
          const days = Number(body?.days ?? 30);
          const targetGame = String(body?.targetGame || '').trim().toUpperCase() || null;
          const targetCategory = targetGame ? null : (String(body?.targetCategory || '').trim() || null);
          const isPublic = body?.isPublic === true;
          const cap = kind === 'percent' ? 90 : 1000000;
          if (!/^[A-Z0-9_-]{3,24}$/.test(code)) throw error(400, 'Kode voucher 3-24 karakter, hanya huruf, angka, tanda hubung, dan garis bawah.');
          if (!Number.isSafeInteger(value) || value < 1 || value > cap) throw error(400, kind === 'percent' ? 'Persentase potongan harus 1-90.' : 'Nominal potongan tidak valid.');
          if (!Number.isSafeInteger(minOrder) || minOrder < 0 || minOrder > 100000000) throw error(400, 'Minimum belanja tidak valid.');
          if (maxDiscount != null && (!Number.isSafeInteger(maxDiscount) || maxDiscount < 1)) throw error(400, 'Plafon potongan tidak valid.');
          if (quota != null && (!Number.isSafeInteger(quota) || quota < 1 || quota > 100000)) throw error(400, 'Kuota tidak valid.');
          if (!Number.isSafeInteger(perUser) || perUser < 1 || perUser > 100) throw error(400, 'Batas per akun tidak valid.');
          if (!Number.isSafeInteger(days) || days < 1 || days > 365) throw error(400, 'Masa berlaku harus 1-365 hari.');
          if (targetCategory && targetCategory.length > 60) throw error(400, 'Kategori target tidak valid.');
          if (targetGame && targetGame.length > 80) throw error(400, 'Game target tidak valid.');
          const { rows } = await pool.query(`INSERT INTO vouchers (code, label, kind, value, min_order, max_discount, quota, per_user, new_buyers_only, target_category, target_game, is_public, active, ends_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true, now() + ($13 || ' days')::interval)
            ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label, kind = EXCLUDED.kind, value = EXCLUDED.value, min_order = EXCLUDED.min_order,
              max_discount = EXCLUDED.max_discount, quota = EXCLUDED.quota, per_user = EXCLUDED.per_user, new_buyers_only = EXCLUDED.new_buyers_only,
              target_category = EXCLUDED.target_category, target_game = EXCLUDED.target_game, is_public = EXCLUDED.is_public, active = true, ends_at = EXCLUDED.ends_at RETURNING code`, [code, String(body?.label || '').slice(0, 80), kind, value, minOrder, maxDiscount, quota, perUser, body?.newBuyersOnly === true, targetCategory, targetGame, isPublic, String(days)]);
          return send(res, 201, { code: rows[0].code, vouchers: await list() });
        }
        if (req.method === 'PATCH' && path.startsWith('/api/admin/vouchers/')) {
          const code = decodeURIComponent(path.slice('/api/admin/vouchers/'.length)).toUpperCase();
          let body;
          try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
          const hasActive = typeof body?.active === 'boolean';
          const hasPublic = typeof body?.isPublic === 'boolean';
          if (!hasActive && !hasPublic) throw error(400, 'Status voucher tidak valid.');
          const { rows } = await pool.query('UPDATE vouchers SET active = COALESCE($2, active), is_public = COALESCE($3, is_public) WHERE code = $1 RETURNING code', [code, hasActive ? body.active : null, hasPublic ? body.isPublic : null]);
          if (!rows[0]) throw error(404, 'Voucher tidak ditemukan.');
          return send(res, 200, { code: rows[0].code, vouchers: await list() });
        }
        throw error(404, 'Voucher tidak ditemukan.');
      }
      // ponytail: pratinjau voucher di checkout. Hitungannya sama dengan yang dipakai saat pesanan dibuat, jadi angka di layar = angka yang ditagih.
      if (req.method === 'POST' && path === '/api/voucher') {
        guard('voucher');
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        const code = String(body?.code || '').trim().toUpperCase();
        if (!/^[A-Z0-9_-]{3,24}$/.test(code)) throw error(400, 'Kode voucher tidak valid.');
        const { rows } = await pool.query(`SELECT id, name, price, gangguan, game, allow_voucher, original_price, promo_ends_at,
          (SELECT s.category FROM supplier_products s WHERE s.sku = products.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products) LIMIT 1) AS category,
          (SELECT s.price FROM supplier_products s WHERE s.sku = products.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products) LIMIT 1) AS admin_cost,
          EXISTS(SELECT 1 FROM admin_users a WHERE a.user_id = $2) AS admin
          FROM products WHERE id = $1 AND enabled = true`, [body?.productId, ownerId]);
        if (!rows[0]) throw error(404, 'Produk tidak tersedia.');
        if (rows[0].gangguan === true) throw error(409, 'Produk ini sedang mengalami gangguan. Pilih nominal lain atau coba kembali beberapa saat lagi.');
        const pricing = effectiveProductPricing(rows[0]);
        const harga = modalAdmin(rows[0], pricing.price);
        const picked = await voucherFor(pool, code, ownerId, harga, rows[0]);
        if (!picked) throw error(400, 'Kode voucher tidak valid.');
        if (picked.error) throw error(400, picked.error);
        return send(res, 200, { voucher: { code: picked.voucher.code, label: picked.voucher.label, discount: picked.discount, total: harga - picked.discount } });
      }
      if (req.method === 'POST' && path === '/api/checkout') {
        guard('checkout');
        let ownerId = null;
        if (req.headers.authorization) ownerId = await authenticatedOwner(req, fetchImpl, env);
        let input;
        try { input = validateCheckout(await readJson(req)); } catch (err) { throw err.status ? err : error(400, err.message); }
        let guestToken = null;
        let tokenHash = null;
        if (!ownerId) {
          if (input.voucherCode) throw error(401, 'Masuk ke akun terlebih dahulu untuk memakai kode voucher.');
          if (!input.contactEmail && !input.contactPhone) throw error(400, 'Isi email atau nomor HP agar struk pesanan dapat dikirim.');
          guestToken = randomBytes(32).toString('hex');
          tokenHash = guestTokenHash(guestToken);
        }
        if (!checkoutReady(env)) throw error(503, 'Checkout belum siap.');
        const { rows } = await pool.query(`SELECT id, name, price, digi_sku, customer_format, gangguan, game, allow_voucher, once_per_account, new_buyers_only, original_price, promo_ends_at,
          (SELECT s.category FROM supplier_products s WHERE s.sku = products.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products) LIMIT 1) AS category,
          (SELECT s.price FROM supplier_products s WHERE s.sku = products.digi_sku AND s.synced_at = (SELECT max(synced_at) FROM supplier_products) LIMIT 1) AS admin_cost,
          EXISTS(SELECT 1 FROM admin_users a WHERE a.user_id = $2) AS admin
          FROM products WHERE id = $1 AND enabled = true`, [input.productId, ownerId]);
        const product = rows[0];
        if (!product) throw error(404, 'Produk tidak tersedia.');
        if (product.gangguan === true) throw error(409, 'Produk ini sedang mengalami gangguan. Pilih nominal lain atau coba kembali beberapa saat lagi.');
        if (!Object.values(customerFormats).includes(product.customer_format)) throw error(422, 'Format tujuan belum didukung.');
        const knownBalance = getCachedBalance();
        const productCost = Number(product.admin_cost);
        if (knownBalance != null && Number.isFinite(productCost) && productCost > 0 && knownBalance < productCost) {
          sendTelegramAlert(fetchImpl, env, `Checkout ditahan: saldo Digiflazz (Rp ${new Intl.NumberFormat('id-ID').format(knownBalance)}) tidak cukup untuk ${product.name} (modal Rp ${new Intl.NumberFormat('id-ID').format(productCost)}).`);
          throw error(503, 'Layanan sedang dalam penyesuaian stok. Silakan coba beberapa saat lagi.');
        }
        // ponytail: admin membeli dengan harga modal supplier, pembeli biasa tetap memakai harga jual.
        const pricing = effectiveProductPricing(product);
        const harga = modalAdmin(product, pricing.price);
        const picked = input.voucherCode ? await voucherFor(pool, input.voucherCode, ownerId, harga, product) : null;
        if (picked?.error) throw error(400, picked.error);
        const discount = picked?.discount ?? 0;
        // ponytail: price = jumlah yang benar-benar ditagih (setelah potongan) karena webhook mencocokkan gross_amount dengan price.
        const amount = harga - discount;
        const methodId = input.paymentMethod || 'qris';
        const provider = paymentProvider(env);
        const method = provider === 'sumopod' ? sumopodMethods[methodId] : PAYMENT_METHODS[methodId];
        if (!method) throw error(400, 'Metode pembayaran tidak dikenal.');
        if (provider === 'midtrans' && VA_METHOD_IDS.has(methodId) && amount < VA_MIN_ORDER) throw error(400, `Virtual Account & Mandiri Bill tersedia untuk pesanan mulai Rp ${new Intl.NumberFormat('id-ID').format(VA_MIN_ORDER)}.`);
        const id = randomUUID();
        let customerNo;
        try { customerNo = buildCustomerNo(product.customer_format, input); } catch (err) { throw error(400, err.message); }
        if ((product.once_per_account === true || product.new_buyers_only === true) && !ownerId) {
          throw error(401, 'Masuk ke akun terlebih dahulu untuk membeli produk promo ini.');
        }
        if (product.new_buyers_only === true && !product.admin) {
          const { rows: prior } = await pool.query("SELECT 1 FROM orders WHERE (owner_id = $1 OR customer_no = $2) AND status IN ('payment_paid', 'fulfillment_pending', 'fulfilled', 'manual_review') LIMIT 1", [ownerId, customerNo]);
          if (prior[0]) throw error(400, 'Produk promo ini khusus untuk pembeli baru.');
        }
        if (product.once_per_account === true && !product.admin) {
          const { rows: prior } = await pool.query("SELECT 1 FROM orders WHERE product_id = $1 AND (owner_id = $2 OR customer_no = $3) AND status IN ('payment_paid', 'fulfillment_pending', 'fulfilled', 'manual_review') LIMIT 1", [product.id, ownerId, customerNo]);
          if (prior[0]) throw error(400, 'Produk promo ini dibatasi 1x transaksi per akun dan ID tujuan.');
        }
        // ponytail: cegah klik ganda / retry jaringan dalam 30 detik untuk tujuan, harga, dan kanal yang sama.
        const kembar = ownerId ? await pool.query(`SELECT id, status, ${PAYMENT_DETAIL_COLUMNS}, payment_detail->>'provider' AS provider
          FROM orders WHERE owner_id = $1 AND product_id = $2 AND customer_no = $3 AND user_id = $4 AND status = 'pending' AND created_at > now() - interval '30 seconds'
            AND COALESCE(voucher_code, '') = $5 AND price = $6 AND COALESCE(payment_channel, '') = $7 ORDER BY created_at DESC LIMIT 1`, [ownerId, product.id, customerNo, input.userId, picked?.voucher.code ?? '', amount, methodId]) : { rows: [] };
        if (kembar.rows[0]) {
          const lama = kembar.rows[0];
          return send(res, 200, {
            orderId: lama.id, paymentChannel: lama.paymentChannel, paymentDetail: lama.paymentDetail ?? null,
            paymentExpiresAt: lama.paymentExpiresAt ? new Date(lama.paymentExpiresAt).toISOString() : null,
            ...(lama.redirectUrl ? { redirectUrl: lama.redirectUrl } : {}),
            manualReview: lama.status === 'manual_review', reused: true
          });
        }
        await pool.query('INSERT INTO orders (id, product_id, product_name, price, digi_sku, customer_no, user_id, zone_id, owner_id, discount, voucher_code, contact_email, contact_phone, payment_environment, guest_token_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)', [id, product.id, product.name, amount, product.digi_sku, customerNo, input.userId, input.zoneId, ownerId, discount, picked?.voucher.code ?? null, input.contactEmail ?? null, input.contactPhone ?? null, paymentEnvironment(env), tokenHash]);
        if (picked && !await redeemVoucher(pool, picked.voucher, id, ownerId, discount)) {
          // Voucher gagal dipakai (misalnya kalah balapan dengan checkout lain): tutup pesanan yang belum ditagih.
          await pool.query("UPDATE orders SET status = 'payment_failed', updated_at = now() WHERE id = $1 AND status = 'pending'", [id]);
          throw error(409, 'Voucher tidak dapat dipakai lagi. Periksa kode voucher lalu coba kembali.');
        }
        if (provider === 'sumopod') {
          const config = sumopodConfig(env);
          if (!config?.key) throw error(503, 'Pembayaran belum siap.');
          let charge;
          try {
            charge = await externalJson(fetchImpl, `${config.apiBase}/api/v1/payments`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json', 'X-Api-Key': config.key },
              body: JSON.stringify(sumopodBody({
                orderId: id, amount, methodId,
                returnUrl: /^https:\/\//i.test(storeUrl) ? `${storeUrl.replace(/\/$/, '')}/struk/${id}` : undefined
              }))
            });
          } catch (err) {
            const status = Number(err?.upstreamStatus);
            const definitive = [400, 401, 402, 403, 404, 406, 409, 422].includes(status);
            console.error('[checkout] sumopod charge gagal:', status ? `HTTP ${status}` : '', err?.message || String(err));
            if (definitive) {
              await pool.query("UPDATE orders SET status = 'payment_failed', updated_at = now() WHERE id = $1 AND status = 'pending'", [id]);
              if (picked) await releaseVoucher(pool, id);
              throw error(502, 'Pembayaran belum dapat dibuat. Coba lagi atau pilih metode lain.');
            }
            const note = 'Status tagihan belum pasti. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
            await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = $3, payment_expires_at = NULL, fulfillment_note = $4, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, { provider: 'sumopod' }, note]);
            alertPayment(fetchImpl, env, id, 'Charge Sumopod ambigu', status ? `HTTP ${status}` : 'tanpa status');
            return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: null, manualReview: true, ...(guestToken ? { guestToken } : {}) });
          }
          if (String(charge?.order_id || '') !== id || Number(charge?.amount) !== amount) {
            const note = 'Tagihan Sumopod dibuat, tetapi data pesanan tidak cocok. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
            await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = $3, payment_expires_at = NULL, fulfillment_note = $4, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, { provider: 'sumopod' }, note]);
            alertPayment(fetchImpl, env, id, 'Tagihan Sumopod tidak cocok', `order_id=${String(charge?.order_id || '-').slice(0, 80)} amount=${charge?.amount ?? '-'}`);
            return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: null, manualReview: true, ...(guestToken ? { guestToken } : {}) });
          }
          const detail = sumopodPaymentDetail(charge);
          const expiresAt = sumopodExpiresAt(charge);
          if (!detail) {
            const note = 'Tagihan sudah dibuat, tetapi tautan pembayaran belum tersedia. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
            await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = $3, payment_expires_at = $4, fulfillment_note = $5, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, { provider: 'sumopod' }, expiresAt, note]);
            alertPayment(fetchImpl, env, id, 'Tagihan Sumopod tanpa tautan', `metode=${methodId}`);
            return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: expiresAt ? expiresAt.toISOString() : null, manualReview: true });
          }
          await pool.query('UPDATE orders SET payment_channel = $2, payment_detail = $3, payment_expires_at = $4, redirect_url = $5, updated_at = now() WHERE id = $1', [id, methodId, detail, expiresAt, detail.redirectUrl]);
          notifyOrder(pool, fetchImpl, env, 'created', id);
          return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: detail, paymentExpiresAt: expiresAt ? expiresAt.toISOString() : null, redirectUrl: detail.redirectUrl, ...(guestToken ? { guestToken } : {}) });
        }
        if (useMidtransSnap(env)) {
          const ttl = customExpiry(env);
          const snapBody = {
            transaction_details: { order_id: id, gross_amount: amount },
            ...(SNAP_PAYMENTS[methodId] ? { enabled_payments: SNAP_PAYMENTS[methodId] } : {}),
            expiry: { unit: ttl.unit, duration: ttl.expiry_duration },
            ...(/^https?:\/\//i.test(storeUrl) ? { callbacks: { finish: `${storeUrl.replace(/\/$/, '')}/struk/${id}${guestToken ? `?token=${encodeURIComponent(guestToken)}` : ''}` } } : {}),
          };
          let snap;
          try {
            snap = await externalJson(fetchImpl, `https://app.${env.MIDTRANS_ENV === 'production' ? '' : 'sandbox.'}midtrans.com/snap/v1/transactions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Basic ${Buffer.from(env.MIDTRANS_SERVER_KEY + ':').toString('base64')}` },
              body: JSON.stringify(snapBody),
            });
          } catch (err) {
            const status = Number(err?.upstreamStatus);
            const definitive = [400, 401, 402, 403, 404, 406].includes(status);
            console.error('[checkout] snap gagal:', status ? `HTTP ${status}` : '', err?.message || String(err));
            if (definitive) {
              await pool.query("UPDATE orders SET status = 'payment_failed', updated_at = now() WHERE id = $1 AND status = 'pending'", [id]);
              if (picked) await releaseVoucher(pool, id);
              throw error(502, 'Pembayaran belum dapat dibuat. Coba lagi atau pilih metode lain.');
            }
            const note = 'Status tagihan belum pasti. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
            await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = NULL, payment_expires_at = NULL, fulfillment_note = $3, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, note]);
            alertPayment(fetchImpl, env, id, 'Snap ambigu tanpa detail', status ? `HTTP ${status}` : 'tanpa status');
            return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: null, manualReview: true, ...(guestToken ? { guestToken } : {}) });
          }
          const rawUrl = String(snap?.redirect_url || '').trim();
          const redirectUrl = /^https:\/\/app\.(sandbox\.)?midtrans\.com\//i.test(rawUrl) ? rawUrl : null;
          const expiresAt = new Date(Date.now() + ttl.expiry_duration * 60_000);
          if (!redirectUrl) {
            const note = 'Tagihan Snap dibuat, tetapi tautan pembayaran belum tersedia. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
            await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = NULL, payment_expires_at = $3, fulfillment_note = $4, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, expiresAt, note]);
            alertPayment(fetchImpl, env, id, 'Tagihan Snap tanpa tautan', `metode=${methodId}`);
            return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: expiresAt.toISOString(), manualReview: true, ...(guestToken ? { guestToken } : {}) });
          }
          await pool.query('UPDATE orders SET payment_channel = $2, payment_detail = NULL, payment_expires_at = $3, redirect_url = $4, updated_at = now() WHERE id = $1', [id, methodId, expiresAt, redirectUrl]);
          notifyOrder(pool, fetchImpl, env, 'created', id);
          return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: expiresAt.toISOString(), redirectUrl, ...(guestToken ? { guestToken } : {}) });
        }
        // ponytail: Core API charge (bukan Snap) supaya QR/VA tampil di halaman invoice sendiri. Tolakan tegas tanpa
        // percobaan ambigu menutup pesanan; kegagalan ambigu (5xx/timeout) masuk manual review untuk rekonsiliasi.

        let charge;
        let chargeError;
        let ambiguous = false;
        const kandidat = methodId === 'qris'
          ? qrisAcquirers(env).map((acquirer) => ({ payment_type: 'qris', qris: { acquirer } }))
          : [method(id, storeUrl, env)];
        // ponytail: coba kanal berurutan dan berhenti pada kanal pertama yang berhasil. order_id tidak berubah,
        // jadi percobaan ulang tidak dapat membuat tagihan dobel. Kegagalan ambigu (tanpa status, timeout, atau 5xx)
        // tidak boleh menutup pesanan: tagihan mungkin sudah terlanjur dibuat di Midtrans.
        for (const [urutan, kanal] of kandidat.entries()) {
          try {
            charge = await externalJson(fetchImpl, `https://api.${env.MIDTRANS_ENV === 'production' ? '' : 'sandbox.'}midtrans.com/v2/charge`, {
              method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Basic ${Buffer.from(env.MIDTRANS_SERVER_KEY + ':').toString('base64')}` },
              body: JSON.stringify({ ...kanal, transaction_details: { order_id: id, gross_amount: amount }, custom_expiry: customExpiry(env) })
            });
            if (urutan > 0) console.warn('[checkout] QRIS dialihkan ke acquirer', kanal.qris.acquirer);
            break;
          } catch (err) {
            chargeError = err;
            const status = Number(err?.upstreamStatus);
            const ambigu = !Number.isInteger(status) || status <= 0 || status === 408 || status === 429 || status >= 500;
            if (ambigu) ambiguous = true;
            const layakUlang = urutan < kandidat.length - 1 && (ambigu || status === 406);
            console.error('[checkout] charge gagal:', kanal?.qris?.acquirer ? `acquirer ${kanal.qris.acquirer}` : '', status ? `HTTP ${status}` : '', err?.message || String(err));
            if (!layakUlang) break;
          }
        }
        if (!charge) {
          const status = Number(chargeError?.upstreamStatus);
          const definitive = [400, 401, 402, 403, 404, 406].includes(status);
          if (definitive && !ambiguous) {
            await pool.query("UPDATE orders SET status = 'payment_failed', updated_at = now() WHERE id = $1 AND status = 'pending'", [id]);
            if (picked) await releaseVoucher(pool, id);
            throw error(502, 'Pembayaran belum dapat dibuat. Coba lagi atau pilih metode lain.');
          }
          // ponytail: status tagihan tidak pasti. Jangan tutup pesanan atau lepas voucher; biarkan admin/rekonsiliasi
          // memeriksa apakah Midtrans sudah membuat tagihan sebelum pembeli mencoba lagi dan membuat tagihan kedua.
          const note = 'Status tagihan belum pasti. Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.';
          await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = NULL, payment_expires_at = NULL, fulfillment_note = $3, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, note]);
          alertPayment(fetchImpl, env, id, 'Charge ambigu tanpa detail', status ? `HTTP ${status}` : 'tanpa status');
          return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: null, manualReview: true });
        }
        const detail = paymentDetail(methodId, charge);
        const expiresAt = expiryDate(charge?.expiry_time);
        if (!detail) {
          const chargeDiag = `status=${charge?.status_code || '-'} actions=${(charge?.actions || []).map(a => a.name).join(',') || 'none'}`;
          console.error('[checkout] Tagihan dibuat tanpa detail:', chargeDiag);
          const note = `Tagihan sudah dibuat, tetapi instruksi pembayaran belum tersedia (${chargeDiag}). Jangan membuat pesanan baru; hubungi admin dengan nomor pesanan ini.`;
          await pool.query("UPDATE orders SET status = 'manual_review', payment_channel = $2, payment_detail = NULL, payment_expires_at = $3, fulfillment_note = $4, updated_at = now() WHERE id = $1 AND status = 'pending'", [id, methodId, expiresAt, note]);
          alertPayment(fetchImpl, env, id, 'Tagihan dibuat tanpa detail', `metode=${methodId} ${chargeDiag}`);
          return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: null, paymentExpiresAt: expiresAt ? expiresAt.toISOString() : null, manualReview: true });
        }
        await pool.query('UPDATE orders SET payment_channel = $2, payment_detail = $3, payment_expires_at = $4, updated_at = now() WHERE id = $1', [id, methodId, detail, expiresAt]);
        notifyOrder(pool, fetchImpl, env, 'created', id);
        return send(res, 201, { orderId: id, paymentChannel: methodId, paymentDetail: detail, paymentExpiresAt: expiresAt ? expiresAt.toISOString() : null, ...(guestToken ? { guestToken } : {}) });
      }
      // ponytail: periksa nickname adalah layanan pemeriksaan per brand (ML memakai cek ML, FF memakai cek FF); hasil disimpan agar tidak membayar berulang.
      if (req.method === 'POST' && path === '/api/check-account') {
        const ownerId = req.headers.authorization ? await authenticatedOwner(req, fetchImpl, env) : null;
        const guestHash = ownerId ? null : createHash('sha256').update(`guest-check:${clientIp(req)}`).digest('hex');
        let body, input;
        try { body = await readJson(req); input = validateCheckout(body); } catch (err) { throw err.status ? err : error(400, err.message); }
        guard(body?.statusOnly === true ? 'checkAccountStatus' : 'checkAccount');
        if (body?.statusOnly === true && body.force === true) throw error(400, 'Permintaan cek status tidak valid.');
        const { rows } = await pool.query('SELECT id, game, customer_format FROM products WHERE id = $1 AND enabled = true', [input.productId]);
        const product = rows[0];
        if (!product) throw error(404, 'Produk tidak tersedia.');
        const checkGame = checkableGame(product.game);
        if (!checkGame) throw error(422, 'Fitur periksa nickname belum tersedia untuk layanan ini.');
        let customer;
        try { customer = buildCustomerNo(product.customer_format, input); } catch (err) { throw error(400, err.message); }
        const brand = String(product.game || '').toUpperCase();
        const statuses = body?.statusOnly === true ? ['pending', 'unknown', 'success', 'failed'] : ['pending', 'unknown'];
        const { rows: pendingRows } = ownerId
          ? await pool.query("SELECT id, ref_id AS \"refId\", status, nickname, region, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (retry_at - now()))))::int AS \"retryAfterSeconds\" FROM account_check_logs WHERE owner_id = $1 AND game = $2 AND user_id = $3 AND zone_id = $4 AND status = ANY($5::text[]) ORDER BY created_at DESC LIMIT 1", [ownerId, brand, input.userId, input.zoneId, statuses])
          : await pool.query("SELECT id, ref_id AS \"refId\", status, nickname, region, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (retry_at - now()))))::int AS \"retryAfterSeconds\" FROM account_check_logs WHERE owner_id IS NULL AND guest_token_hash = $1 AND game = $2 AND user_id = $3 AND zone_id = $4 AND status = ANY($5::text[]) ORDER BY created_at DESC LIMIT 1", [guestHash, brand, input.userId, input.zoneId, statuses]);
        if (body?.statusOnly === true) {
          const log = pendingRows[0];
          if (!log) throw error(409, 'Status pemeriksaan nickname tidak ditemukan.');
          if (log.status === 'success' && log.nickname) return send(res, 200, { check: { nickname: cleanNickname(log.nickname) || log.nickname, region: log.region || '', cached: false } });
          if (log.status === 'failed') return send(res, 200, { check: { status: 'failed' } });
          return send(res, 200, { check: { status: 'pending', retryAfterSeconds: log.retryAfterSeconds } });
        }
        if (pendingRows[0] && pendingRows[0].retryAfterSeconds > 0) return send(res, 200, { check: { status: 'pending', retryAfterSeconds: pendingRows[0].retryAfterSeconds } });
        if (!pendingRows[0] && body?.force !== true) {
          const cached = await pool.query("SELECT nickname, region, checked_at FROM account_checks WHERE game = $1 AND user_id = $2 AND zone_id = $3 AND checked_at > now() - interval '7 days'", [brand, input.userId, input.zoneId]);
          if (cached.rows[0]) {
            return send(res, 200, { check: { nickname: cleanNickname(cached.rows[0].nickname) || cached.rows[0].nickname, region: cached.rows[0].region || '', cached: true, checkedAt: new Date(cached.rows[0].checked_at).toISOString() } });
          }
        }
        if (!checkReady(env)) throw error(503, 'Fitur periksa nickname belum aktif di server ini.');
        const { rows: skuRows } = await pool.query('SELECT sku, price FROM supplier_products WHERE sku = $1 AND synced_at = (SELECT max(synced_at) FROM supplier_products)', [checkGame.sku]);
        if (!skuRows[0]) throw error(503, 'SKU pemeriksaan nickname belum aktif di Digiflazz.');
        if (Number(skuRows[0].price) !== 5) throw error(503, 'Harga SKU pemeriksaan nickname tidak sesuai konfigurasi.');
        let logId;
        let refId;
        if (pendingRows[0]) {
          const claimed = await pool.query("UPDATE account_check_logs SET retry_at = now() + interval '1 minute' WHERE id = $1 AND retry_at <= now() AND status IN ('pending', 'unknown') RETURNING id, ref_id AS \"refId\"", [pendingRows[0].id]);
          if (!claimed.rows[0]) return send(res, 200, { check: { status: 'pending', retryAfterSeconds: 60 } });
          logId = claimed.rows[0].id;
          refId = claimed.rows[0].refId;
        } else {
          const used = ownerId
            ? await pool.query("SELECT count(*)::int AS count FROM account_check_logs WHERE owner_id = $1 AND created_at > now() - interval '24 hours'", [ownerId])
            : await pool.query("SELECT count(*)::int AS count FROM account_check_logs WHERE owner_id IS NULL AND guest_token_hash = $1 AND created_at > now() - interval '24 hours'", [guestHash]);
          if (used.rows[0].count >= maxChecksPerDay) throw error(429, 'Batas pemeriksaan nickname harian tercapai. Coba lagi besok.');
          const provider = checkRequest(env, checkGame, input, product, Number(skuRows[0].price));
          const inserted = ownerId
            ? await pool.query("INSERT INTO account_check_logs (owner_id, game, user_id, zone_id, ref_id, customer_no, buyer_sku_code, status, retry_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',now() + interval '1 minute') ON CONFLICT (owner_id, game, user_id, zone_id) WHERE status IN ('pending', 'unknown') DO NOTHING RETURNING id, ref_id AS \"refId\"", [ownerId, brand, input.userId, input.zoneId, provider.expected.refId, customer, checkGame.sku])
            : await pool.query("INSERT INTO account_check_logs (owner_id, guest_token_hash, game, user_id, zone_id, ref_id, customer_no, buyer_sku_code, status, retry_at) VALUES (NULL,$1,$2,$3,$4,$5,$6,$7,'pending',now() + interval '1 minute') RETURNING id, ref_id AS \"refId\"", [guestHash, brand, input.userId, input.zoneId, provider.expected.refId, customer, checkGame.sku]);
          if (!inserted.rows[0]) return send(res, 200, { check: { status: 'pending', retryAfterSeconds: 60 } });
          logId = inserted.rows[0].id;
          refId = inserted.rows[0].refId;
        }
        let phase = 'provider_request';
        const waitMs = String(env.DIGIFLAZZ_OTOMAX_REPORT_SECRET || '').trim() && checkReportWaitMs > 0 ? checkReportWaitMs : 0;
        let earlyOutcome = null;
        let resolveWaiter = null;
        const onOutcome = (outcome) => {
          earlyOutcome = outcome;
          if (resolveWaiter) resolveWaiter(outcome);
        };
        if (waitMs > 0) addCheckWaiter(refId, onOutcome);
        try {
          const provider = checkRequest(env, checkGame, input, product, Number(skuRows[0].price), refId);
          const response = await fetchImpl(provider.url, provider.options);
          let reply = '';
          try { reply = await response.text(); } catch {}
          const result = checkResult(reply, provider.expected);
          if (!response.ok && !['pending', 'failed'].includes(result?.status)) {
            console.error('[check-account] Otomax rejected request:', checkDiagnostic(response, reply, provider.expected));
            throw error(502, 'Fitur periksa nickname sedang tidak tersedia. Coba lagi nanti.');
          }
          if (!result) {
            console.error('[check-account] Otomax response not verified:', checkDiagnostic(response, reply, provider.expected));
            throw error(502, 'Digiflazz belum memberi nickname yang dapat diverifikasi.');
          }
          if (result.status === 'pending') {
            await pool.query("UPDATE account_check_logs SET status = 'pending', retry_at = now() + interval '1 minute' WHERE id = $1 AND status IN ('pending', 'unknown')", [logId]);
            const retryDeadline = Date.now() + 60000;
            let outcome = earlyOutcome;
            if (!outcome && waitMs > 0) {
              outcome = await new Promise((resolve) => {
                let done = false;
                const finish = (value) => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  res.off?.('close', onClose);
                  resolveWaiter = null;
                  resolve(value);
                };
                const onClose = () => finish(null);
                const timer = setTimeout(() => finish(null), waitMs);
                resolveWaiter = finish;
                res.once?.('close', onClose);
                if (earlyOutcome) finish(earlyOutcome);
              });
            }
            if (res.destroyed || res.writableEnded) return;
            if (outcome?.status === 'success' && outcome.nickname) {
              return send(res, 200, { check: { nickname: cleanNickname(outcome.nickname) || outcome.nickname, region: outcome.region || '', cached: false, checkedAt: new Date().toISOString() } });
            }
            if (outcome?.status === 'failed') {
              return send(res, 200, { check: { status: 'failed' } });
            }
            const retryAfterSeconds = waitMs > 0 ? Math.max(1, Math.ceil((retryDeadline - Date.now()) / 1000)) : 60;
            return send(res, 200, { check: { status: 'pending', retryAfterSeconds } });
          }
          if (result.status === 'failed') {
            await pool.query("UPDATE account_check_logs SET status = 'failed' WHERE id = $1", [logId]);
            return send(res, 200, { check: { status: 'failed' } });
          }
          if (result.status !== 'success') throw error(502, 'Digiflazz belum memberi nickname yang dapat diverifikasi.');
          phase = 'cache_write';
          await pool.query('INSERT INTO account_checks (game, user_id, zone_id, nickname, region, checked_at) VALUES ($1,$2,$3,$4,$5, now()) ON CONFLICT (game, user_id, zone_id) DO UPDATE SET nickname = EXCLUDED.nickname, region = EXCLUDED.region, checked_at = now()', [brand, input.userId, input.zoneId, result.nickname, result.region]);
          await pool.query("UPDATE account_check_logs SET status = 'success', nickname = $2, region = $3 WHERE id = $1", [logId, result.nickname, result.region]);
          return send(res, 200, { check: { nickname: result.nickname, region: result.region, cached: false, checkedAt: new Date().toISOString() } });
        } catch (err) {
          try { await pool.query("UPDATE account_check_logs SET status = 'unknown', retry_at = now() + interval '1 minute' WHERE id = $1 AND status IN ('pending', 'unknown')", [logId]); } catch {}
          if (!err.status) console.error('[check-account] failed:', `phase=${phase}`, `name=${err?.name || 'Error'}`, `code=${String(err?.cause?.code || err?.code || '-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || '-'}`);
          throw err.status ? err : error(502, 'Fitur periksa nickname sedang tidak tersedia. Coba lagi nanti.');
        } finally {
          if (waitMs > 0) removeCheckWaiter(refId, onOutcome);
        }
      }
      if (req.method === 'GET' && path === '/api/ratings') {
        const game = (new URL(req.url, 'http://localhost').searchParams.get('game') || '').trim();
        if (!game) throw error(400, 'Nama layanan wajib diisi.');
        const { rows } = await pool.query("SELECT count(*)::int AS count, avg(r.score)::float AS average FROM order_ratings r JOIN orders o ON o.id = r.order_id JOIN products p ON p.id = o.product_id WHERE p.game = $1 AND o.status = 'fulfilled'", [game]);
        const average = rows[0]?.average ? Math.round(Number(rows[0].average) * 10) / 10 : null;
        return send(res, 200, { rating: { count: Number(rows[0]?.count || 0), average } });
      }
      // ponytail: tombol unduh butuh PNG dari Midtrans, tetapi endpoint itu tanpa header CORS sehingga fetch browser
      // selalu gagal. Server yang mengambil, dan hanya untuk pemilik pesanan serta host Midtrans.
      if (req.method === 'GET' && /^\/api\/orders\/[^/]+\/qr\.png$/.test(path)) {
        const id = path.split('/')[3];
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        let rows;
        if (req.headers.authorization) {
          const ownerId = await authenticatedOwner(req, fetchImpl, env);
          ({ rows } = await pool.query("SELECT payment_detail->>'qrUrl' AS \"qrUrl\" FROM orders WHERE owner_id = $1 AND id = $2", [ownerId, id]));
        } else {
          const tokenHash = guestTokenHash(requestGuestToken(req));
          if (!tokenHash) throw error(401, 'Sesi tidak valid.');
          ({ rows } = await pool.query("SELECT payment_detail->>'qrUrl' AS \"qrUrl\" FROM orders WHERE owner_id IS NULL AND guest_token_hash = $1 AND id = $2", [tokenHash, id]));
        }
        const qrUrl = rows[0]?.qrUrl;
        if (!qrUrl) throw error(404, 'Kode QR tidak tersedia.');
        let target;
        try { target = new URL(qrUrl); } catch { throw error(404, 'Kode QR tidak tersedia.'); }
        if (target.protocol !== 'https:' || !/^(api(\.sandbox)?|merchants-app(\.sbx)?)\.midtrans\.com$/.test(target.hostname)) throw error(404, 'Kode QR tidak tersedia.');
        const upstream = await fetchImpl(target.toString(), { signal: AbortSignal.timeout(12000) });
        if (!upstream.ok) throw error(502, 'Kode QR belum dapat diunduh.');
        const image = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': image.length, 'content-disposition': `attachment; filename="melonbyte-qr-${id}.png"`, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' });
        return res.end(image);
      }
      if (req.method === 'GET' && path === '/api/orders') {
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        const params = new URL(req.url, 'http://local').searchParams;
        const groups = { active: ['pending', 'payment_paid', 'fulfillment_pending', 'manual_review'], done: ['fulfilled'], failed: ['payment_failed', 'fulfillment_failed', 'refunded'] };
        const statuses = groups[params.get('status')] || null;
        const q = (params.get('q') || '').trim().slice(0, 60).replace(/[%_\\]/g, '');
        const pageSize = 5;
        const page = Math.max(1, Number.parseInt(params.get('page'), 10) || 1);
        const where = ['owner_id = $1'];
        const values = [ownerId];
        if (statuses) { values.push(statuses); where.push(`status = ANY($${values.length})`); }
        if (q) { values.push(`%${q}%`); where.push(`(product_name ILIKE $${values.length} OR id::text ILIKE $${values.length})`); }
        const clause = where.join(' AND ');
        const { rows: counted } = await pool.query(`SELECT count(*)::int AS total FROM orders WHERE ${clause}`, values);
        const { rows } = await pool.query(`SELECT id, CASE WHEN status = 'fulfillment_failed' AND digi_next_retry_at IS NOT NULL THEN 'fulfillment_pending' ELSE status END AS status, product_name AS "productName", price, discount, voucher_code AS "voucherCode", user_id AS "userId", zone_id AS "zoneId", created_at AS "createdAt" FROM orders WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, values);
        return send(res, 200, { orders: rows, total: counted[0]?.total || 0, page, pageSize });
      }
      if (req.method === 'GET' && path === '/api/orders/saved-targets') {
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        const game = (new URL(req.url, 'http://local').searchParams.get('game') || '').trim().slice(0, 80);
        if (!game) return send(res, 200, { targets: [] });
        const { rows } = await pool.query(`SELECT DISTINCT ON (o.user_id, o.zone_id) o.user_id AS "userId", o.zone_id AS "zoneId", o.created_at AS "createdAt",
          (SELECT ac.nickname FROM account_checks ac WHERE upper(ac.game) = upper(p.game) AND ac.user_id = o.user_id AND ac.zone_id = o.zone_id LIMIT 1) AS nickname
          FROM orders o JOIN products p ON p.id = o.product_id
          WHERE o.owner_id = $1 AND upper(p.game) = upper($2) AND o.user_id <> ''
          ORDER BY o.user_id, o.zone_id, o.created_at DESC LIMIT 8`, [ownerId, game]);
        rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        return send(res, 200, { targets: rows.slice(0, 5).map(({ userId, zoneId, nickname }) => ({ userId, zoneId: zoneId || '', ...(nickname ? { nickname } : {}) })) });
      }
      if (req.method === 'GET' && path.startsWith('/api/orders/')) {
        const id = path.slice('/api/orders/'.length);
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        let rows;
        if (req.headers.authorization) {
          const ownerId = await authenticatedOwner(req, fetchImpl, env);
          ({ rows } = await pool.query(`SELECT id, status, product_name AS "productName", price, discount, voucher_code AS "voucherCode", user_id AS "userId", zone_id AS "zoneId", fulfillment_sn AS "sn", fulfillment_note AS "fulfillmentNote", refund_note AS "refundNote", refunded_at AS "refundedAt", digi_next_retry_at AS "digiNextRetryAt", ${PAYMENT_DETAIL_COLUMNS}, (SELECT score FROM order_ratings WHERE order_id = orders.id) AS "ratingScore", (SELECT note FROM order_ratings WHERE order_id = orders.id) AS "ratingNote" FROM orders WHERE owner_id = $1 AND id = $2`, [ownerId, id]));
        } else {
          const tokenHash = guestTokenHash(requestGuestToken(req));
          if (!tokenHash) throw error(401, 'Sesi tidak valid.');
          ({ rows } = await pool.query(`SELECT id, status, product_name AS "productName", price, discount, voucher_code AS "voucherCode", user_id AS "userId", zone_id AS "zoneId", fulfillment_sn AS "sn", fulfillment_note AS "fulfillmentNote", refund_note AS "refundNote", refunded_at AS "refundedAt", digi_next_retry_at AS "digiNextRetryAt", ${PAYMENT_DETAIL_COLUMNS}, NULL::int AS "ratingScore", NULL::text AS "ratingNote" FROM orders WHERE owner_id IS NULL AND guest_token_hash = $1 AND id = $2`, [tokenHash, id]));
        }
        if (!rows[0]) throw error(404, 'Pesanan tidak ditemukan.');
        const order = await reconcilePending(pool, fetchImpl, env, rows[0]);
        if (order.status === 'fulfillment_failed' && order.digiNextRetryAt) {
          return send(res, 200, { order: { ...order, status: 'fulfillment_pending', fulfillmentNote: null, digiNextRetryAt: undefined } });
        }
        return send(res, 200, { order: { ...order, digiNextRetryAt: undefined } });
      }
      if (req.method === 'POST' && /^\/api\/orders\/[^/]+\/rating$/.test(path)) {
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        const id = path.split('/')[3];
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        const body = await readJson(req);
        const score = Number(body?.score);
        if (!Number.isInteger(score) || score < 1 || score > 5) throw error(400, 'Pilih nilai 1 sampai 5 bintang.');
        const note = String(body?.note || '').trim();
        if (note.length > 500) throw error(400, 'Catatan penilaian maksimal 500 karakter.');
        const { rows } = await pool.query('SELECT status FROM orders WHERE owner_id = $1 AND id = $2', [ownerId, id]);
        if (!rows[0]) throw error(404, 'Pesanan tidak ditemukan.');
        if (rows[0].status !== 'fulfilled') throw error(409, 'Penilaian bisa dikirim setelah pesanan selesai.');
        await pool.query('INSERT INTO order_ratings (order_id, owner_id, score, note) VALUES ($1, $2, $3, $4) ON CONFLICT (order_id) DO UPDATE SET score = EXCLUDED.score, note = EXCLUDED.note, updated_at = now()', [id, ownerId, score, note || null]);
        return send(res, 200, { rating: { score, note: note || null } });
      }
      if (req.method === 'POST' && path === '/api/webhooks/sumopod') {
        const notice = await readJson(req);
        if (!env.SUMOPOD_WEBHOOK_TOKEN) throw error(503, 'Webhook Sumopod belum dikonfigurasi.');
        const event = sumopodWebhook(notice);
        const sah = sumopodTokenValid(env, req.headers['x-webhook-token']);
        if (!sah) throw error(401, 'Notifikasi tidak sah.');
        // ponytail: log setelah token lolos, supaya endpoint publik tidak bisa membanjiri log dengan isi pilihannya sendiri.
        console.error('[webhook] sumopod:', event.orderId.slice(0, 80), event.event.slice(0, 40), 'sah');
        if (event.event === 'payment.test' || !event.orderId) return send(res, 200, { received: true, applied: false });
        if (!idPattern.test(event.orderId)) return send(res, 200, { received: true, applied: false });
        if (!ready(env)) throw error(503, 'Webhook belum siap.');
        if (event.paid || event.failed) {
          const { rows } = await pool.query("SELECT price, status, paid_at, payment_detail->>'provider' AS provider FROM orders WHERE id = $1", [event.orderId]);
          if (!rows[0] || rows[0].provider !== 'sumopod') return send(res, 200, { received: true, applied: false });
          if (Number(rows[0].price) !== event.amount) {
            alertPayment(fetchImpl, env, event.orderId, 'Nominal webhook Sumopod tidak cocok', `amount=${event.amount} price=${rows[0].price}`);
            return send(res, 200, { received: true, applied: false });
          }
          if (event.failed && !event.paid) {
            // ponytail: kabar gagal setelah uang tercatat lunas tidak boleh memundurkan pesanan; cukup alarm.
            if (rows[0].paid_at) {
              alertPayment(fetchImpl, env, event.orderId, 'Webhook Sumopod gagal setelah lunas', `status=${rows[0].status} amount=${event.amount}`);
              return send(res, 200, { received: true, applied: false });
            }
            await failPayment(pool, event.orderId, event.amount);
            return send(res, 200, { received: true });
          }
          const applied = await markPaid(pool, event.orderId, event.amount);
          if (!applied && rows[0].status === 'payment_failed' && event.paid) {
            alertPayment(fetchImpl, env, event.orderId, 'Pembayaran Sumopod masuk setelah pesanan ditutup', `amount=${event.amount}`);
          }
          // ponytail: balas 2xx dulu; pengiriman Digiflazz bisa lebih lama dari batas webhook 10 detik.
          send(res, 200, { received: true, applied: Boolean(applied) });
          if (applied === 'paid') setImmediate(() => claimAndFulfill(pool, fetchImpl, env, event.orderId).catch((err) => {
            console.error('[webhook] sumopod fulfillment gagal:', event.orderId, err?.message || String(err));
          }));
          return;
        }
        return send(res, 200, { received: true });
      }
      if (req.method === 'POST' && path === '/api/webhooks/midtrans') {
        const notice = await readJson(req);
        const noticeStatus = String(notice?.transaction_status || '');
        const webhookKey = env.MIDTRANS_SIGNATURE_KEY || env.MIDTRANS_SERVER_KEY;
        const sah = paymentSignature(notice, webhookKey);
        if (!sah) throw error(401, 'Notifikasi tidak sah.');
        const idToko = idPattern.test(String(notice?.order_id || ''));
        // ponytail: log hanya setelah signature lolos, supaya endpoint publik tidak bisa membanjiri log dengan isi pilihannya sendiri.
        console.error('[webhook] midtrans:', String(notice?.order_id).slice(0, 80), noticeStatus.slice(0, 40), idToko ? 'sah' : 'sah (id di luar toko)');
        // ponytail: notifikasi sah selalu dijawab 200 supaya Midtrans berhenti mengulang kirim dan berhenti mengirim surel peringatan; id di luar pola pesanan toko cukup diabaikan tanpa menyentuh basis data.
        if (!idToko) return send(res, 200, { received: true, applied: false });
        // ponytail: dua provider bisa aktif bergantian; syarat provider ikut di dalam UPDATE supaya notifikasi satu
        // provider tidak bisa menyentuh tagihan provider lain, tanpa query tambahan yang bisa balapan.
        if (['settlement', 'capture'].includes(noticeStatus)) {
          if (!verifiedPayment(notice, webhookKey)) {
            alertPayment(fetchImpl, env, notice.order_id, 'Notifikasi pembayaran tidak lolos verifikasi', `status=${noticeStatus} fraud=${notice.fraud_status || '-'}`);
            return send(res, 200, { received: true, applied: false });
          }
          if (!ready(env)) throw error(503, 'Webhook belum siap.');
          // ponytail: satu UPDATE status dijalankan sebelum balas supaya `applied` jujur; pengiriman Digiflazz yang bisa
          // lebih lama dari batas retry Midtrans (10 detik) baru dilepas setelah 2xx terkirim.
          const state = await markPaid(pool, notice.order_id, Number(notice.gross_amount));
          if (state === 'already_paid') return send(res, 200, { received: true, applied: false });
          if (!state) {
            alertPayment(fetchImpl, env, notice.order_id, 'Pembayaran sah tidak dapat diterapkan', `status=${noticeStatus} gross=${notice.gross_amount}`);
            return send(res, 200, { received: true, applied: false });
          }
          send(res, 200, { received: true, applied: true });
          if (state === 'paid') setImmediate(() => claimAndFulfill(pool, fetchImpl, env, notice.order_id).catch((err) => {
            console.error('[webhook] midtrans fulfillment gagal:', notice.order_id, err?.message || String(err));
            alertPayment(fetchImpl, env, notice.order_id, 'Pengiriman setelah pembayaran gagal', `status=${noticeStatus} gross=${notice.gross_amount}`);
          }));
          return;
        }
        if (['expire', 'deny', 'cancel'].includes(noticeStatus)) {
          await failPayment(pool, notice.order_id, Number(notice.gross_amount));
        }
        return send(res, 200, { received: true });
      }
      if (req.method === 'POST' && /^\/api\/admin\/orders\/[^/]+\/check-digiflazz$/.test(path)) {
        const id = path.split('/')[4];
        await authenticatedAdmin(req, pool, fetchImpl, env);
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        if (!ready(env)) throw error(503, 'Pemeriksaan tidak siap.');
        const { rows } = await pool.query(`UPDATE orders SET digi_checked_at = now(), updated_at = now()
          WHERE id = $1 AND status IN ('fulfillment_pending', 'manual_review') AND paid_at IS NOT NULL
            AND (digiflazz_claimed_at IS NULL OR digiflazz_claimed_at < now() - interval '5 minutes')
            AND (digi_checked_at IS NULL OR digi_checked_at < now() - interval '5 minutes')
          RETURNING id, digi_sku, customer_no, price, digi_retry_count, (SELECT price FROM supplier_products WHERE sku = orders.digi_sku) AS cost`, [id]);
        if (!rows[0]) throw error(409, 'Belum waktunya diperiksa atau status tidak sesuai.');
        await submitDigi(pool, fetchImpl, env, rows[0]);
        return send(res, 200, { checked: true });
      }
      // ponytail: tanda gangguan per produk; satu-satunya cara menonaktifkan satu nominal tanpa mengubah harga atau status tampil.
      if (req.method === 'POST' && /^\/api\/admin\/products\/[^/]+\/outage$/.test(path)) {
        const sku = path.split('/')[4];
        await authenticatedAdmin(req, pool, fetchImpl, env);
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        if (typeof body?.gangguan !== 'boolean') throw error(400, 'Status gangguan tidak valid.');
        const { rows } = await pool.query('UPDATE products SET gangguan = $2 WHERE id = $1 RETURNING id, gangguan', [sku, body.gangguan]);
        if (!rows[0]) throw error(404, 'Produk tidak ada di katalog toko.');
        return send(res, 200, { product: { sku: rows[0].id, gangguan: rows[0].gangguan === true } });
      }
      // ponytail: webhook Digiflazz (HMAC-SHA1 di header X-Hub-Signature) menutup celah status "Pending" saat balasan sinkron belum final.
      if (req.method === 'POST' && path === '/api/webhooks/digiflazz') {
        if (!env.DIGIFLAZZ_WEBHOOK_SECRET) throw error(503, 'Webhook Digiflazz belum dikonfigurasi.');
        const raw = await readRaw(req);
        const provided = String(req.headers['x-hub-signature'] || '').replace(/^sha1=/i, '').trim().toLowerCase();
        const expected = createHmac('sha1', env.DIGIFLAZZ_WEBHOOK_SECRET).update(raw, 'utf8').digest('hex');
        const valid = /^[a-f\d]{40}$/.test(provided) && timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
        if (!valid) {
          console.error('[webhook] digiflazz: tanda tangan tidak sah');
          throw error(401, 'Tanda tangan tidak sah.');
        }
        let notice;
        try { notice = JSON.parse(raw); } catch { throw error(400, 'JSON tidak valid.'); }
        const event = String(req.headers['x-digiflazz-event'] || '').trim().toLowerCase();
        if (event === 'ping') {
          console.error('[webhook] digiflazz: ping diterima, konfigurasi webhook sudah benar');
          return send(res, 200, { received: true });
        }
        const data = notice?.data;
        const refId = String(data?.ref_id || '');
        const parsedRef = parseDigiRefId(refId);
        // ponytail: ref id di luar pola pesanan toko cukup dijawab 200 supaya Digiflazz tidak mengulang kirim.
        if (!parsedRef) {
          console.error(`[webhook] digiflazz: notifikasi tanpa ref id pesanan diabaikan (event: ${event || 'tanpa header'})`);
          return send(res, 200, { received: true, applied: false });
        }
        const { orderId, retryCount } = parsedRef;
        const status = String(data?.status || '');
        const nickname = cleanNickname(data?.sn);
        const checkStatus = status === 'Pending' || String(data?.rc) === '03' ? 'pending' : status === 'Sukses' && String(data?.rc) === '00' && nickname ? 'success' : status === 'Gagal' ? 'failed' : null;
        if (retryCount === 0 && checkStatus && Object.values(checkGames).some(game => game.sku === data?.buyer_sku_code)) {
          if (await applyAndNotifyCheck({ refId: orderId, sku: data?.buyer_sku_code, customerNo: data?.customer_no, status: checkStatus, nickname })) {
            return send(res, 200, { received: true, applied: true });
          }
        }
        if (status === 'Pending') {
          await pool.query("UPDATE orders SET updated_at = now() WHERE id = $1 AND COALESCE(digi_retry_count, 0) = $2 AND digi_sku = $3 AND customer_no = $4 AND status = 'fulfillment_pending'", [orderId, retryCount, data?.buyer_sku_code, data?.customer_no]);
          return send(res, 200, { received: true });
        }
        const next = status === 'Sukses' && String(data?.rc) === '00' ? 'fulfilled' : status === 'Gagal' && ['02', '44'].includes(String(data?.rc)) ? 'fulfillment_failed' : 'manual_review';
        const sn = typeof data?.sn === 'string' && data.sn.trim() ? data.sn.trim().slice(0, 120) : null;
        const note = typeof data?.message === 'string' && data.message.trim() ? data.message.trim().slice(0, 200) : null;
        const willAutoRetry = next === 'fulfillment_failed' && String(data?.rc) === '02' && retryCount < AUTO_RETRY_MAX;
        const { rows } = await pool.query("UPDATE orders SET status = $2, fulfillment_sn = COALESCE($3, fulfillment_sn), fulfillment_note = COALESCE($4, fulfillment_note), digi_next_retry_at = CASE WHEN $8::boolean THEN now() + interval '75 seconds' ELSE NULL END, updated_at = now() WHERE id = $1 AND digi_sku = $5 AND customer_no = $6 AND COALESCE(digi_retry_count, 0) = $7 AND status IN ('fulfillment_pending', 'manual_review') RETURNING id, status, product_name AS \"productName\", price, fulfillment_sn AS \"sn\"", [orderId, next, sn, note, data?.buyer_sku_code, data?.customer_no, retryCount, willAutoRetry]);
        if (!rows[0]) return send(res, 200, { received: true, applied: false });
        if (next === 'fulfilled') {
          notifyOrder(pool, fetchImpl, env, 'fulfilled', orderId);
          const priceLabel = Number.isFinite(Number(rows[0].price)) ? ` · Rp ${new Intl.NumberFormat('id-ID').format(Number(rows[0].price))}` : '';
          sendTelegramAlert(fetchImpl, env, `Pesanan selesai · ${rows[0].productName || data?.buyer_sku_code || 'Produk'}${priceLabel} · pesanan ${orderId}${rows[0].sn || sn ? ` · SN: ${rows[0].sn || sn}` : ''}`);
        } else if (next === 'fulfillment_failed' && !willAutoRetry) {
          notifyOrder(pool, fetchImpl, env, 'failed', orderId);
          const reason = String(data?.rc) === '44'
            ? 'Saldo Digiflazz tidak cukup — isi saldo lalu klik Kirim ulang di Admin'
            : retryCount >= AUTO_RETRY_MAX
              ? 'Pengiriman Digiflazz gagal setelah 3x percobaan ulang'
              : 'Pengiriman Digiflazz gagal';
          alertPayment(fetchImpl, env, orderId, reason, note || 'transaksi gagal di provider');
        } else if (next === 'manual_review') {
          alertPayment(fetchImpl, env, orderId, 'Pengiriman Digiflazz perlu ditinjau', note || `status=${status || '-'}`);
        }
        return send(res, 200, { received: true });
      }
      // ponytail: report callback Otomax (GET dengan token path rahasia) memperbarui hasil cek nickname segera tanpa menunggu jeda 1 menit.
      if (req.method === 'GET' && path.startsWith('/api/webhooks/otomax/')) {
        const secret = String(env.DIGIFLAZZ_OTOMAX_REPORT_SECRET || '').trim();
        if (!secret) throw error(503, 'Report Otomax belum dikonfigurasi.');
        let provided = '';
        try { provided = decodeURIComponent(path.slice('/api/webhooks/otomax/'.length)).trim(); } catch {}
        const left = Buffer.from(provided, 'utf8');
        const right = Buffer.from(secret, 'utf8');
        if (!provided || left.length !== right.length || !timingSafeEqual(left, right)) {
          console.error('[webhook] otomax: token tidak sah');
          throw error(401, 'Token tidak sah.');
        }
        const report = checkReport(new URL(req.url, 'http://localhost').searchParams);
        if (!report || !idPattern.test(report.refId)) return send(res, 200, { received: true, applied: false });
        const updated = await applyAndNotifyCheck(report);
        return send(res, 200, { received: true, applied: Boolean(updated) });
      }
      // ponytail: refund hanya untuk pesanan yang sudah dibayar tetapi itemnya belum terkirim; 'manual' menandai dana yang dikembalikan di luar sistem.
      if (req.method === 'GET' && path === '/api/admin/refunds') {
        await authenticatedAdmin(req, pool, fetchImpl, env);
        const { rows } = await pool.query(`SELECT id, status, product_name AS "productName", price, discount, user_id AS "userId", zone_id AS "zoneId", fulfillment_note AS "fulfillmentNote", refunded_at AS "refundedAt", refund_note AS "refundNote", created_at AS "createdAt" FROM orders WHERE status IN ${refundableSql} AND paid_at IS NOT NULL ORDER BY updated_at ASC, id ASC LIMIT 100`);
        const { rows: refunded } = await pool.query(`SELECT o.id, o.product_name AS "productName", o.price, o.refunded_at AS "refundedAt", o.refund_note AS "refundNote", e.method AS "refundMethod", e.note AS "refundAuditNote", (SELECT email FROM auth.users u WHERE u.id = e.admin_id) AS "refundedBy" FROM orders o LEFT JOIN LATERAL (SELECT admin_id, method, note FROM refund_events WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1) e ON true WHERE o.status = 'refunded' ORDER BY o.refunded_at DESC NULLS LAST, o.id DESC LIMIT 20`);
        return send(res, 200, { orders: rows, refunded });
      }
      if (req.method === 'POST' && /^\/api\/admin\/orders\/[^/]+\/refund$/.test(path)) {
        const id = path.split('/')[4];
        const adminId = await authenticatedAdmin(req, pool, fetchImpl, env);
        if (!idPattern.test(id)) throw error(404, 'Pesanan tidak ditemukan.');
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        const manual = body?.manual === true;
        const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 200) : '';
        if (manual && note.length < 3) throw error(400, 'Isi catatan refund manual (contoh: transfer bank BCA).');
        const { rows } = await pool.query('SELECT id, status, price, paid_at AS "paidAt", digiflazz_claimed_at AS "claimedAt", updated_at AS "updatedAt" FROM orders WHERE id = $1', [id]);
        const order = rows[0];
        if (!order) throw error(404, 'Pesanan tidak ditemukan.');
        if (order.status === 'refunded') throw error(409, 'Pesanan ini sudah direfund.');
        if (!REFUNDABLE_STATUSES.includes(order.status)) throw error(409, 'Status pesanan ini tidak dapat direfund.');
        if (!order.paidAt) throw error(409, 'Pembayaran belum terkonfirmasi; refund belum dapat diproses.');
        // ponytail: pengiriman yang masih berjalan bisa mendarat setelah dana dikembalikan. Tunggu hasilnya dulu,
        // kecuali klaim sudah menggantung terlalu lama dan admin memutuskan secara sadar.
        if (order.status === 'fulfillment_pending' && order.claimedAt && Date.now() - new Date(order.claimedAt).getTime() < 15 * 60 * 1000) {
          throw error(409, 'Pengiriman masih berjalan. Tunggu hasil Digiflazz sebelum refund.');
        }
        if (!manual) {
          if (!env.MIDTRANS_SERVER_KEY) throw error(503, 'Refund otomatis belum dikonfigurasi. Gunakan penandaan manual.');
          try {
            const refund = await externalJson(fetchImpl, `https://api.${env.MIDTRANS_ENV === 'production' ? '' : 'sandbox.'}midtrans.com/v2/${order.id}/refund`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Basic ${Buffer.from(env.MIDTRANS_SERVER_KEY + ':').toString('base64')}` },
              body: JSON.stringify({ refund_key: `${order.id}-refund`, amount: Number(order.price), reason: 'Pesanan tidak dapat dipenuhi' })
            });
            if (String(refund?.status_code || '') !== '200') throw error(502, 'Midtrans menolak refund ini.');
          } catch (err) {
            console.error('[refund] midtrans gagal:', order.id, err?.upstreamStatus ? `HTTP ${err.upstreamStatus}` : '', err?.message || String(err));
            throw error(502, 'Midtrans menolak refund ini. Periksa dashboard Midtrans, atau gunakan penandaan manual dengan catatan.');
          }
        }
        const refundNote = manual ? `Manual: ${note}` : 'Refund otomatis melalui Midtrans';
        const { rows: done } = await pool.query(`WITH updated AS (
          UPDATE orders SET status = 'refunded', refunded_at = now(), refund_note = $2, updated_at = now()
          WHERE id = $1 AND status IN ${refundableSql} AND paid_at IS NOT NULL
          RETURNING id, price
        )
        INSERT INTO refund_events (order_id, admin_id, method, amount, note)
        SELECT id, $3, $4, price, $5 FROM updated
        RETURNING order_id`, [id, refundNote, adminId, manual ? 'manual' : 'midtrans', manual ? note : refundNote]);
        if (!done[0]) throw error(409, 'Status pesanan berubah; muat ulang halaman.');
        await releaseVoucher(pool, id);
        notifyOrder(pool, fetchImpl, env, 'refunded', id);
        return send(res, 200, { refunded: true, manual });
      }
      // ponytail: Penghapusan akun diajukan lewat surel supaya pemilik akun dapat diverifikasi manual sebelum data dihapus.
      if (req.method === 'POST' && path === '/api/account/deletion-request') {
        guard('deletion');
        const ownerId = await authenticatedOwner(req, fetchImpl, env);
        const to = String(env.SUPPORT_EMAIL || env.MAIL_FROM || '').trim();
        if (!mailReady(env) || !to) throw error(503, 'Pengajuan penghapusan belum dapat diproses. Hubungi kontak dukungan.');
        const { rows } = await pool.query('SELECT email FROM auth.users WHERE id = $1', [ownerId]);
        const requestedAt = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
        const mail = await sendOrderEmail(fetchImpl, env, to, {
          subject: `Pengajuan penghapusan akun ${String(ownerId).slice(0, 8)}`,
          html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6"><p>Pengguna berikut mengajukan penghapusan akun:</p><ul><li>Email terdaftar: ${escapeHtml(rows[0]?.email || 'tidak diketahui')}</li><li>ID akun: ${escapeHtml(ownerId)}</li><li>Waktu pengajuan: ${escapeHtml(requestedAt)} WIB</li></ul><p>Hapus data akun paling lambat 14 hari kerja, lalu kirim konfirmasi ke email terdaftar. Riwayat transaksi tetap disimpan sesuai kewajiban pembukuan.</p></div>`,
        });
        if (!mail.ok) throw error(502, 'Pengajuan belum dapat dikirim. Coba lagi atau hubungi kontak dukungan.');
        return send(res, 200, { requested: true });
      }
      // ponytail: login nomor HP menukar nomor jadi sesi lewat metadata akun; email hanya keluar setelah kata sandi terbukti benar.
      if (req.method === 'POST' && path === '/api/auth/login') {
        guard('login');
        let url;
        try { url = new URL(env.SUPABASE_URL); } catch { throw error(503, 'Autentikasi belum siap.'); }
        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !env.SUPABASE_ANON_KEY) throw error(503, 'Autentikasi belum siap.');
        let body;
        try { body = await readJson(req); } catch (err) { throw err.status ? err : error(400, err.message); }
        const phone = typeof body?.phone === 'string' ? body.phone.trim() : '';
        const password = typeof body?.password === 'string' ? body.password : '';
        if (!/^\+[1-9]\d{7,14}$/.test(phone) || password.length < 1 || password.length > 200) throw error(400, 'Nomor HP atau kata sandi tidak valid.');
        const { rows } = await pool.query("SELECT email FROM auth.users WHERE raw_user_meta_data->>'requested_phone' = $1 ORDER BY created_at ASC LIMIT 5", [phone]);
        for (const row of rows) {
          let response;
          try {
            response = await fetchImpl(new URL('/auth/v1/token?grant_type=password', url).href, {
              method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, 'content-type': 'application/json' },
              body: JSON.stringify({ email: row.email, password }), redirect: 'error', signal: AbortSignal.timeout(12000)
            });
          } catch { throw error(502, 'Autentikasi tidak tersedia.'); }
          if (response.ok) {
            let session;
            try { session = await response.json(); } catch { throw error(502, 'Respons autentikasi tidak valid.'); }
            if (typeof session?.access_token !== 'string' || typeof session?.refresh_token !== 'string') throw error(502, 'Respons autentikasi tidak valid.');
            return send(res, 200, { session: { access_token: session.access_token, refresh_token: session.refresh_token } });
          }
          let failure = '';
          try { failure = JSON.stringify(await response.json()); } catch {}
          if (response.status === 400 && /email not confirmed|email_not_confirmed/i.test(failure)) return send(res, 200, { needsConfirmation: true, email: row.email });
          if (response.status !== 400) throw error(502, 'Autentikasi tidak tersedia.');
        }
        throw error(401, 'Nomor HP atau kata sandi salah.');
      }
      throw error(404, 'Endpoint tidak ditemukan.');
    } catch (err) {
      if (!err.status) console.error('API error:', err);
      send(res, err.status || 500, { error: err.status ? err.message : 'Kesalahan server. Coba lagi nanti.' });
    }
  };
}

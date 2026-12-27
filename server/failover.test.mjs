import assert from 'node:assert/strict';
import test from 'node:test';
import { baseSku, findBackupCandidates, maxSafeCost, normalizeProductName, pickBestFailover } from './failover.mjs';

test('baseSku melepas akhiran cadangan berpemisah tanpa merusak angka SKU utama', () => {
  assert.equal(baseSku('mlwdp-b1'), 'mlwdp');
  assert.equal(baseSku('mlwdp_2'), 'mlwdp');
  assert.equal(baseSku('MLWDP-BACKUP'), 'mlwdp');
  assert.equal(baseSku('mlwdp-cadangan2'), 'mlwdp');
  assert.equal(baseSku('ml86'), 'ml86');
  assert.equal(baseSku('ml860'), 'ml860');
  assert.notEqual(baseSku('ml86'), baseSku('ml860'));
});

test('normalizeProductName menghapus tanda cadangan sambil mempertahankan angka dan wilayah', () => {
  assert.equal(normalizeProductName('Mobile Legends 86 Diamonds (Backup)'), 'mobile legends 86 diamonds');
  assert.equal(normalizeProductName('Mobile Legends 86 Diamonds [Cadangan 2]'), 'mobile legends 86 diamonds');
  assert.equal(normalizeProductName('Mobile Legends 86 Diamonds (Indonesia)'), 'mobile legends 86 diamonds (indonesia)');
  assert.notEqual(
    normalizeProductName('Mobile Legends 86 Diamonds (Indonesia)'),
    normalizeProductName('Mobile Legends 86 Diamonds (Malaysia)')
  );
});

test('maxSafeCost menerapkan batas anti-rugi QRIS dan menghormati override failover_max_cost', () => {
  const manual = { price: 30000, price_mode: 'manual' };
  assert.equal(maxSafeCost(manual, { provider: 'midtrans' }), 29790);
  assert.equal(maxSafeCost(manual, { provider: 'sumopod' }), 29490);
  assert.equal(maxSafeCost({ ...manual, failover_max_cost: 28500 }, { provider: 'midtrans' }), 28500);

  const auto = { price: 30000, price_mode: 'auto' };
  assert.equal(maxSafeCost(auto, { provider: 'midtrans', prevCost: 20000 }), 23000);
});

test('pickBestFailover memilih cadangan termurah yang aman dan menolak cadangan yang rugi atau beda wilayah', () => {
  const product = {
    id: 'mlwdp',
    digi_sku: 'mlwdp',
    name: 'Weekly Diamond Pass (Indonesia)',
    game: 'MOBILE LEGENDS',
    category: 'Games',
    price: 29500,
    price_mode: 'manual',
  };
  const supplier = [
    { id: 'mlwdp-b1', name: 'Weekly Diamond Pass (Indonesia) Backup', game: 'MOBILE LEGENDS', category: 'Games', price: 29400 },
    { id: 'mlwdp-b2', name: 'Weekly Diamond Pass (Indonesia)', game: 'MOBILE LEGENDS', category: 'Games', price: 28900 },
    { id: 'mlwdp-my', name: 'Weekly Diamond Pass (Malaysia)', game: 'MOBILE LEGENDS', category: 'Games', price: 25000 },
    { id: 'ffwdp-b1', name: 'Weekly Diamond Pass (Indonesia)', game: 'FREE FIRE', category: 'Games', price: 26000 },
  ];
  const res = pickBestFailover(product, supplier, { provider: 'midtrans' });
  assert.equal(res.candidate?.sku, 'mlwdp-b2');
  assert.equal(res.candidate?.price, 28900);

  // Bila batas modal eksplisit terlalu ketat, semua cadangan ditolak
  const strict = pickBestFailover({ ...product, failover_max_cost: 28000 }, supplier, { provider: 'midtrans' });
  assert.equal(strict.candidate, null);
  assert.equal(strict.matchedCount, 2);

  // Nama sama persis lintas kode SKU berbeda tetap terdeteksi bila bukan produk aktif terpisah
  const byName = findBackupCandidates(product, [
    { id: 'alt-wdp-sellerx', name: 'Weekly Diamond Pass (Indonesia) (Cadangan)', game: 'MOBILE LEGENDS', category: 'Games', price: 28800 },
    { id: 'enabled-other', name: 'Weekly Diamond Pass (Indonesia)', game: 'MOBILE LEGENDS', category: 'Games', price: 28700 },
  ], { enabledIds: new Set(['mlwdp', 'enabled-other']) });
  assert.deepEqual(byName.map((c) => c.sku), ['alt-wdp-sellerx']);
});

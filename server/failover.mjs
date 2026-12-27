// Logika auto-failover SKU cadangan Digiflazz tanpa perlu pemetaan manual satu per satu.
// Menjaga batas modal anti-rugi (setelah biaya QRIS) dan mencegah pindah ke nominal atau wilayah berbeda.

const BACKUP_SKU_SUFFIX = /[-_](?:b\d+|backup\d*|cadangan\d*|alt\d*|\d+)$/i;
const BACKUP_NAME_TAG = /(?:\s*(?:\(|\[)\s*(?:backup|cadangan|alt|cad|b\d+)(?:\s*\d+)?\s*(?:\)|\])|\s+(?:backup|cadangan|alt)(?:\s*\d+)?$)/gi;

export function baseSku(sku) {
  const clean = String(sku || '').trim().toLowerCase();
  if (!clean) return '';
  const stripped = clean.replace(BACKUP_SKU_SUFFIX, '');
  return stripped || clean;
}

export function normalizeProductName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(BACKUP_NAME_TAG, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function maxSafeCost(product, { provider = 'midtrans', prevCost = null, effectivePrice = null } = {}) {
  const explicit = Number(product?.failover_max_cost ?? product?.failoverMaxCost);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);

  const sell = Number(effectivePrice ?? product?.price ?? 0);
  if (!Number.isFinite(sell) || sell <= 0) return 0;

  // Batas impas bersih setelah biaya QRIS agar tidak pernah otomatis pindah ke seller yang rugi.
  const qrisBreakEven = provider === 'sumopod'
    ? Math.floor(sell * (1 - 0.007) - 300)
    : Math.floor(sell * (1 - 0.007));

  if ((product?.price_mode || product?.priceMode) === 'auto') {
    const prev = Number(prevCost);
    if (Number.isFinite(prev) && prev > 0) return Math.round(prev * 1.15);
    return Math.max(0, qrisBreakEven);
  }
  return Math.max(0, qrisBreakEven);
}

export function findBackupCandidates(product, activeSupplierItems = [], { excludeSkus = new Set(), enabledIds = new Set() } = {}) {
  const productId = String(product?.id || product?.sku || '').trim();
  const currentSku = String(product?.digi_sku || productId).trim();
  if (!productId) return [];

  const targetBase = baseSku(productId);
  const targetGame = String(product?.game || '').trim().toLowerCase();
  const targetCat = String(product?.category || '').trim().toLowerCase();
  const targetName = normalizeProductName(product?.name);

  const bySku = new Map();
  for (const raw of activeSupplierItems) {
    const sku = String(raw?.sku ?? raw?.id ?? '').trim();
    if (!sku || sku === currentSku || excludeSkus.has(sku)) continue;

    const candGame = String(raw?.game || '').trim().toLowerCase();
    if (targetGame && candGame && candGame !== targetGame) continue;

    const candCat = String(raw?.category || '').trim().toLowerCase();
    if (targetCat && candCat && candCat !== targetCat) continue;

    const price = Number(raw?.price);
    if (!Number.isFinite(price) || price <= 0) continue;

    const isSuffixMatch = Boolean(targetBase) && baseSku(sku) === targetBase;
    const isNameMatch = !isSuffixMatch
      && Boolean(targetName)
      && normalizeProductName(raw?.name) === targetName
      && (!enabledIds.has(sku) || sku === productId);

    if (!isSuffixMatch && !isNameMatch) continue;
    const matchKind = isSuffixMatch ? 'suffix' : 'name';
    const existing = bySku.get(sku);
    if (!existing || (existing.matchKind !== 'suffix' && matchKind === 'suffix')) {
      bySku.set(sku, {
        sku,
        name: String(raw?.name || '').trim(),
        game: String(raw?.game || '').trim(),
        category: String(raw?.category || '').trim(),
        price,
        matchKind,
      });
    }
  }
  return [...bySku.values()];
}

export function pickBestFailover(product, activeSupplierItems = [], opts = {}) {
  const candidates = findBackupCandidates(product, activeSupplierItems, opts);
  const maxCost = maxSafeCost(product, opts);
  const eligible = candidates
    .filter((c) => c.price > 0 && c.price <= maxCost)
    .sort((a, b) => {
      if (a.price !== b.price) return a.price - b.price;
      if (a.matchKind !== b.matchKind) return a.matchKind === 'suffix' ? -1 : 1;
      return a.sku.localeCompare(b.sku);
    });
  return {
    candidate: eligible[0] || null,
    maxCost,
    matchedCount: candidates.length,
  };
}

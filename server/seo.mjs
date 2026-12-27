// Renderer HTML SEO dinamis untuk rute publik SPA Melonbyte.
// Menyuntikkan title, description, canonical, hreflang, Open Graph, JSON-LD, dan noscript sebelum JavaScript dimuat.

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonLd(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function formatRp(amount) {
  return `Rp ${new Intl.NumberFormat('id-ID').format(Number(amount) || 0)}`;
}

const STATIC_PAGES = {
  '/': {
    title: 'Melonbyte | Top up Game, Pulsa, E-Money, dan Tagihan',
    description: 'Melonbyte melayani top up game, pulsa, e-money, dan tagihan secara otomatis di Indonesia. Harga final, bayar QRIS atau Virtual Account.',
  },
  '/katalog': {
    title: 'Katalog Layanan | Melonbyte',
    description: 'Daftar lengkap layanan top up game, pulsa, paket data, e-money, dan tagihan yang tersedia di Melonbyte Indonesia.',
  },
  '/syarat': {
    title: 'Syarat dan Ketentuan | Melonbyte',
    description: 'Syarat dan ketentuan layanan top up game, pulsa, e-money, dan tagihan di Melonbyte.',
  },
  '/privasi': {
    title: 'Kebijakan Privasi | Melonbyte',
    description: 'Kebijakan privasi dan pengelolaan data pengguna di Melonbyte.',
  },
  '/kontak': {
    title: 'Kontak | Melonbyte',
    description: 'Hubungi tim dukungan Melonbyte untuk bantuan pesanan top up game, pulsa, e-money, dan tagihan.',
  },
};

export function parseSameAs(raw) {
  return String(raw || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => /^https:\/\/[A-Za-z0-9.-]+/.test(item));
}

export function isPublicSeoPath(pathname) {
  return Boolean(STATIC_PAGES[pathname]) || pathname.startsWith('/game/');
}

export function decodeGameFromPath(pathname) {
  if (!pathname.startsWith('/game/')) return null;
  const raw = pathname.slice('/game/'.length);
  if (!raw || raw.includes('/')) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded && decoded.length <= 80 ? decoded : null;
  } catch {
    return null;
  }
}

export function renderSeoHtml(templateHtml, { path = '/', storeUrl = 'https://melonbyte.biz.id', game = null, products = [], sameAs = [] } = {}) {
  const origin = String(storeUrl || 'https://melonbyte.biz.id').replace(/\/+$/, '');
  const isGamePage = Boolean(game);
  const activeProducts = Array.isArray(products) ? products.filter((p) => Number(p?.price) > 0) : [];
  const prices = activeProducts.map((p) => Number(p.price)).sort((a, b) => a - b);

  let title = STATIC_PAGES['/'].title;
  let description = STATIC_PAGES['/'].description;
  let canonicalPath = STATIC_PAGES[path] ? path : '/';
  let robots = 'index, follow';

  if (STATIC_PAGES[path]) {
    title = STATIC_PAGES[path].title;
    description = STATIC_PAGES[path].description;
    canonicalPath = path;
  } else if (isGamePage) {
    canonicalPath = `/game/${encodeURIComponent(game)}`;
    title = `Top up ${game} | Melonbyte`;
    if (prices.length > 0) {
      description = `Top up ${game} di Melonbyte mulai ${formatRp(prices[0])}. Tersedia ${prices.length} nominal aktif, harga final, proses otomatis dengan QRIS atau Virtual Account.`;
    } else {
      description = `Beli ${game} di Melonbyte Indonesia. Harga final, proses otomatis.`;
      robots = 'noindex, follow';
    }
  }

  const canonicalUrl = origin + canonicalPath;
  const orgNode = {
    '@type': 'Organization',
    '@id': `${origin}/#organization`,
    name: 'Melonbyte',
    alternateName: ['Melonbyte Indonesia', 'Melonbyte Top Up'],
    url: `${origin}/`,
    areaServed: 'ID',
    address: { '@type': 'PostalAddress', addressCountry: 'ID' },
    logo: { '@type': 'ImageObject', url: `${origin}/icon-192.png`, width: 192, height: 192 },
    ...(sameAs.length > 0 ? { sameAs } : {}),
  };
  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      url: `${origin}/`,
      name: 'Melonbyte',
      alternateName: ['Melonbyte Indonesia', 'Melonbyte Top Up'],
      inLanguage: 'id-ID',
      description: 'Top up game, pulsa, e-money, dan tagihan dengan harga final dan proses otomatis di Indonesia.',
    },
    orgNode,
  ];

  if (isGamePage && prices.length > 0) {
    graph.push({
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Melonbyte', item: `${origin}/` },
        { '@type': 'ListItem', position: 2, name: 'Katalog', item: `${origin}/katalog` },
        { '@type': 'ListItem', position: 3, name: game, item: canonicalUrl },
      ],
    });
    graph.push({
      '@type': 'Product',
      name: `Top up ${game} - Melonbyte`,
      description,
      brand: { '@type': 'Brand', name: game },
      offers: {
        '@type': 'AggregateOffer',
        priceCurrency: 'IDR',
        lowPrice: prices[0],
        highPrice: prices[prices.length - 1],
        offerCount: prices.length,
        availability: 'https://schema.org/InStock',
        url: canonicalUrl,
      },
    });
  }

  const jsonLd = safeJsonLd({ '@context': 'https://schema.org', '@graph': graph });
  let html = String(templateHtml || '');

  html = html.replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`);
  html = html.replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${escapeHtml(description)}" />`);
  html = html.replace(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`);
  html = html.replace(/<link\s+rel="alternate"\s+hreflang="id-ID"\s+href="[^"]*"\s*\/?>/i, `<link rel="alternate" hreflang="id-ID" href="${escapeHtml(canonicalUrl)}" />`);
  html = html.replace(/<link\s+rel="alternate"\s+hreflang="x-default"\s+href="[^"]*"\s*\/?>/i, `<link rel="alternate" hreflang="x-default" href="${escapeHtml(canonicalUrl)}" />`);
  html = html.replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${escapeHtml(title)}" />`);
  html = html.replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${escapeHtml(description)}" />`);
  html = html.replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`);
  html = html.replace(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${escapeHtml(title)}" />`);
  html = html.replace(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${escapeHtml(description)}" />`);
  html = html.replace(/<script\s+type="application\/ld\+json">[\s\S]*?<\/script>/i, `<script type="application/ld+json">${jsonLd}</script>`);

  if (/<meta\s+name="robots"/i.test(html)) {
    html = html.replace(/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i, `<meta name="robots" content="${robots}" />`);
  } else {
    html = html.replace(/<\/head>/i, `        <meta name="robots" content="${robots}" />\n    </head>`);
  }

  if (isGamePage && activeProducts.length > 0) {
    const listHtml = activeProducts.slice(0, 12)
      .map((p) => `<li>${escapeHtml(p.name)} - ${escapeHtml(formatRp(p.price))}</li>`)
      .join('');
    const noscriptBlock = `<noscript><main><h1>${escapeHtml(`Top up ${game} di Melonbyte`)}</h1><p>${escapeHtml(description)}</p><ul>${listHtml}</ul><p><a href="/katalog">Lihat semua katalog Melonbyte</a></p></main></noscript>`;
    if (/<noscript>[\s\S]*?<\/noscript>/i.test(html)) {
      html = html.replace(/<noscript>[\s\S]*?<\/noscript>/i, noscriptBlock);
    } else {
      html = html.replace(/<div\s+id="root"><\/div>/i, `<div id="root"></div>\n        ${noscriptBlock}`);
    }
  }

  return html;
}

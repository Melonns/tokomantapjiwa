import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { createHandler } from './app.mjs';
import { decodeGameFromPath, isPublicSeoPath, parseSameAs, renderSeoHtml } from './seo.mjs';

const template = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('renderSeoHtml menyuntikkan canonical, title, hreflang, schema produk, dan noscript per halaman game', () => {
  const html = renderSeoHtml(template, {
    path: '/game/MOBILE%20LEGENDS',
    storeUrl: 'https://melonbyte.biz.id',
    game: 'MOBILE LEGENDS',
    products: [
      { name: '5 Diamonds', price: 1500 },
      { name: 'Weekly Diamond Pass', price: 28500 },
    ],
    sameAs: ['https://instagram.com/melonbyte.id', 'https://threads.net/@melonbyte.id'],
  });

  assert.match(html, /<title>Top up MOBILE LEGENDS \| Melonbyte<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/melonbyte\.biz\.id\/game\/MOBILE%20LEGENDS" \/>/);
  assert.match(html, /<link rel="alternate" hreflang="id-ID" href="https:\/\/melonbyte\.biz\.id\/game\/MOBILE%20LEGENDS" \/>/);
  assert.match(html, /<meta property="og:url" content="https:\/\/melonbyte\.biz\.id\/game\/MOBILE%20LEGENDS" \/>/);
  assert.match(html, /<meta name="robots" content="index, follow" \/>/);
  assert.match(html, /mulai Rp 1\.500/);
  assert.match(html, /"lowPrice":1500/);
  assert.match(html, /"highPrice":28500/);
  assert.match(html, /"sameAs":\["https:\/\/instagram\.com\/melonbyte\.id","https:\/\/threads\.net\/@melonbyte\.id"\]/);
  assert.match(html, /<noscript>.*Weekly Diamond Pass.*<\/noscript>/);
});

test('renderSeoHtml menandai halaman game tanpa produk aktif sebagai noindex untuk mencegah soft-404', () => {
  const html = renderSeoHtml(template, {
    path: '/game/TIDAK%20ADA',
    storeUrl: 'https://melonbyte.biz.id',
    game: 'TIDAK ADA',
    products: [],
  });
  assert.match(html, /<meta name="robots" content="noindex, follow" \/>/);
});

test('parseSameAs dan helper rute hanya menerima URL HTTPS dan rute publik yang valid', () => {
  assert.deepEqual(parseSameAs('https://instagram.com/a, http://unsafe.test, https://threads.net/@b'), ['https://instagram.com/a', 'https://threads.net/@b']);
  assert.equal(isPublicSeoPath('/'), true);
  assert.equal(isPublicSeoPath('/katalog'), true);
  assert.equal(isPublicSeoPath('/game/FREE%20FIRE'), true);
  assert.equal(isPublicSeoPath('/admin'), false);
  assert.equal(isPublicSeoPath('/api/products'), false);
  assert.equal(decodeGameFromPath('/game/FREE%20FIRE'), 'FREE FIRE');
  assert.equal(decodeGameFromPath('/game/a/b'), null);
});

test('server menyajikan HTML SEO dinamis untuk /game/:nama dengan metadata dan schema dari database', async () => {
  const pool = {
    async query(sql, params) {
      if (sql.includes('lower(p.game) = lower($1)')) {
        assert.equal(params[0], 'MOBILE LEGENDS');
        return { rows: [{ name: 'Weekly Diamond Pass', price: 27900, game: 'MOBILE LEGENDS' }] };
      }
      return { rows: [] };
    },
  };
  const server = createServer(createHandler({
    pool,
    env: { STORE_URL: 'https://melonbyte.biz.id', SOCIAL_SAME_AS: 'https://instagram.com/melonbyte.id' },
    indexHtml: template,
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/game/MOBILE%20LEGENDS`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    const body = await res.text();
    assert.match(body, /<title>Top up MOBILE LEGENDS \| Melonbyte<\/title>/);
    assert.match(body, /mulai Rp 27\.900/);
    assert.match(body, /"sameAs":\["https:\/\/instagram\.com\/melonbyte\.id"\]/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

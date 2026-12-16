// Uji penarik ikon game: unduh dari App Store lalu tulis ke folder publik.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BRAND_ICONS, detectImageType, GAME_ICONS, refreshGameIcons } from './game-icons.mjs'

const gambar = Buffer.alloc(30000, 7)
gambar[0] = 0xff
gambar[1] = 0xd8
const potong = () => gambar.buffer.slice(gambar.byteOffset, gambar.byteOffset + gambar.byteLength)

const appUntukUrl = (url) => {
  const id = Number(new URL(url).searchParams.get('id'))
  const item = GAME_ICONS.find((entry) => entry.trackId === id)
  return item ? { trackId: item.trackId, bundleId: item.bundleId, trackName: 'Uji Game', version: '1.0', artworkUrl512: 'https://contoh.test/ikon.jpg' } : null
}

async function denganFolder(kerja) {
  const folder = await mkdtemp(join(tmpdir(), 'melon-ikon-'))
  try {
    return await kerja(folder)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test('semua ikon game diunduh lalu ditulis ke folder tujuan', () => denganFolder(async (folder) => {
  const dipanggil = []
  const fetchImpl = async (url) => {
    dipanggil.push(url)
    if (url.includes('/lookup')) return { ok: true, status: 200, json: async () => ({ results: [appUntukUrl(url)].filter(Boolean) }) }
    return { ok: true, status: 200, arrayBuffer: async () => potong() }
  }
  const hasil = await refreshGameIcons({ fetchImpl, folders: [folder] })
  assert.equal(hasil.length, GAME_ICONS.length)
  assert.ok(hasil.every((item) => item.ok), JSON.stringify(hasil))
  assert.ok(dipanggil.some((url) => url.includes('country=id')))
  for (const item of GAME_ICONS) {
    const isi = await readFile(join(folder, `${item.slug}.jpg`))
    assert.equal(isi.length, gambar.length)
  }
}))

test('kegagalan satu game tidak menghentikan game lain', () => denganFolder(async (folder) => {
  let pencarian = 0
  const fetchImpl = async (url) => {
    if (url.includes('/lookup')) {
      pencarian += 1
      if (pencarian === 1) return { ok: false, status: 503, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ results: [appUntukUrl(url)].filter(Boolean) }) }
    }
    return { ok: true, status: 200, arrayBuffer: async () => potong() }
  }
  const hasil = await refreshGameIcons({ fetchImpl, folders: [folder] })
  assert.equal(hasil[0].ok, false)
  assert.match(hasil[0].error, /Pencarian/)
  assert.equal(hasil.filter((item) => item.ok).length, GAME_ICONS.length - 1)
}))

test('berkas yang terlalu kecil ditolak supaya tidak menimpa ikon bagus', () => denganFolder(async (folder) => {
  const fetchImpl = async (url) => url.includes('/lookup')
    ? { ok: true, status: 200, json: async () => ({ results: [appUntukUrl(url)].filter(Boolean) }) }
    : { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(10) }
  const hasil = await refreshGameIcons({ fetchImpl, folders: [folder] })
  assert.ok(hasil.every((item) => !item.ok))
  assert.match(hasil[0].error, /terlalu kecil/)
}))

test('hasil App Store dengan bundleId berbeda ditolak agar tidak salah logo perusahaan', () => denganFolder(async (folder) => {
  const fetchImpl = async (url) => url.includes('/lookup')
    ? { ok: true, status: 200, json: async () => ({ results: [{ trackId: 999999, bundleId: 'com.perusahaan.lain', trackName: 'Aplikasi Lain', version: '1.0', artworkUrl512: 'https://contoh.test/ikon.jpg' }] }) }
    : { ok: true, status: 200, arrayBuffer: async () => potong() }
  const hasil = await refreshGameIcons({ fetchImpl, folders: [folder] })
  assert.ok(hasil.every((item) => !item.ok))
  assert.match(hasil[0].error, /bundle resmi/i)
}))

test('berkas non-JPEG/non-PNG ditolak meski ukurannya besar', () => denganFolder(async (folder) => {
  const bukanGambar = Buffer.alloc(30000, 0x20)
  const payload = () => bukanGambar.buffer.slice(bukanGambar.byteOffset, bukanGambar.byteOffset + bukanGambar.byteLength)
  const fetchImpl = async (url) => url.includes('/lookup')
    ? { ok: true, status: 200, json: async () => ({ results: [appUntukUrl(url)].filter(Boolean) }) }
    : { ok: true, status: 200, arrayBuffer: async () => payload() }
  const hasil = await refreshGameIcons({ fetchImpl, folders: [folder] })
  assert.ok(hasil.every((item) => !item.ok))
  assert.match(hasil[0].error, /bukan gambar/i)
}))

test('detectImageType mengenali JPEG, PNG, WebP, dan menolak selain itu', () => {
  assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png')
  assert.equal(detectImageType(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary')), 'image/webp')
  assert.equal(detectImageType(Buffer.from('<svg></svg>')), null)
  assert.equal(detectImageType(Buffer.from([0x00, 0x01])), null)
})

test('BRAND_ICONS lintas kategori memuat slug, brandKey, category, trackId, dan bundleId resmi', () => {
  assert.ok(BRAND_ICONS.length >= 15)
  const kategori = new Set(BRAND_ICONS.map((i) => i.category))
  assert.ok(kategori.has('Games'))
  assert.ok(kategori.has('E-Money'))
  assert.ok(kategori.has('Pulsa'))
  assert.ok(kategori.has('TV'))
  for (const item of BRAND_ICONS) {
    assert.match(item.slug, /^[a-z0-9-]+$/)
    assert.ok(item.brandKey && item.brandKey === item.brandKey.toLowerCase())
    assert.ok(Number.isInteger(item.trackId) && item.trackId > 0)
    assert.ok(typeof item.bundleId === 'string' && item.bundleId.includes('.'))
  }
})

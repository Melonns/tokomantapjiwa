// Menarik ulang ikon resmi game dari App Store Indonesia.
// Dipakai oleh tombol "Perbarui gambar game" di panel admin.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const GAME_ICONS = [
  { slug: 'mobile-legends', trackId: 1160056295, bundleId: 'com.mobile.legends' },
  { slug: 'free-fire', trackId: 1300146617, bundleId: 'com.dts.freefireth' },
  { slug: 'genshin-impact', trackId: 1517783697, bundleId: 'com.miHoYo.GenshinImpact' },
  { slug: 'honkai-star-rail', trackId: 1599719154, bundleId: 'com.HoYoverse.hkrpgoversea' },
  { slug: 'speed-drifters', trackId: 1416604843, bundleId: 'com.garena.game.fctw' },
]

export const BRAND_ICONS = [
  // Games tambahan
  { slug: 'pubg-mobile', brandKey: 'pubg mobile', category: 'Games', trackId: 1330123889, bundleId: 'com.tencent.ig' },
  { slug: 'honor-of-kings', brandKey: 'honor of kings', category: 'Games', trackId: 1619254071, bundleId: 'com.levelinfinite.sgameGlobal' },
  { slug: 'roblox', brandKey: 'roblox', category: 'Games', trackId: 431946152, bundleId: 'com.roblox.robloxmobile' },
  { slug: 'call-of-duty-mobile', brandKey: 'call of duty mobile', category: 'Games', trackId: 1465688043, bundleId: 'com.garena.game.codm' },
  { slug: 'arena-of-valor', brandKey: 'arena of valor', category: 'Games', trackId: 1222857607, bundleId: 'com.garena.game.kgid' },
  { slug: 'wild-rift', brandKey: 'league of legends wild rift', category: 'Games', trackId: 1480616990, bundleId: 'com.riotgames.league.wildrift' },
  { slug: 'wuthering-waves', brandKey: 'wuthering waves', category: 'Games', trackId: 6475033368, bundleId: 'com.kurogame.wutheringwaves.global' },
  { slug: 'zenless-zone-zero', brandKey: 'zenless zone zero', category: 'Games', trackId: 1606356401, bundleId: 'com.HoYoverse.Nap' },
  { slug: 'magic-chess-go-go', brandKey: 'magic chess go go', category: 'Games', trackId: 6612014908, bundleId: 'com.mobilechess.gp' },
  { slug: 'clash-of-clans', brandKey: 'clash of clans', category: 'Games', trackId: 529479190, bundleId: 'com.supercell.magic' },
  // E-Money
  { slug: 'linkaja', brandKey: 'linkaja', category: 'E-Money', trackId: 984436451, bundleId: 'com.telkomsel.wallet' },
  { slug: 'astrapay', brandKey: 'astrapay', category: 'E-Money', trackId: 1487585085, bundleId: 'com.ada.astrapay' },
  // Pulsa & Data
  { slug: 'tri', brandKey: 'tri', category: 'Pulsa', trackId: 1276444056, bundleId: 'com.bimatri.hutchison' },
  // Hiburan / Streaming
  { slug: 'vidio', brandKey: 'vidio', category: 'TV', trackId: 1048858798, bundleId: 'com.kmk.vidio' },
  { slug: 'netflix', brandKey: 'netflix', category: 'TV', trackId: 363590051, bundleId: 'com.netflix.Netflix' },
  { slug: 'spotify', brandKey: 'spotify', category: 'TV', trackId: 324684580, bundleId: 'com.spotify.client' },
  { slug: 'vision-plus', brandKey: 'vision+', category: 'TV', trackId: 977117822, bundleId: 'indovision.indovision' },
  { slug: 'wetv', brandKey: 'wetv', category: 'TV', trackId: 1441531611, bundleId: 'com.tencent.qqlivei18n' },
  { slug: 'viu', brandKey: 'viu', category: 'TV', trackId: 1044543328, bundleId: 'com.vuclip.primeapp' },
]

export function detectImageType(berkas) {
  if (!berkas || berkas.length < 4) return null
  if (berkas[0] === 0xff && berkas[1] === 0xd8) return 'image/jpeg'
  if (berkas[0] === 0x89 && berkas[1] === 0x50 && berkas[2] === 0x4e && berkas[3] === 0x47) return 'image/png'
  if (
    berkas.length >= 12 &&
    berkas[0] === 0x52 && berkas[1] === 0x49 && berkas[2] === 0x46 && berkas[3] === 0x46 &&
    berkas[8] === 0x57 && berkas[9] === 0x45 && berkas[10] === 0x42 && berkas[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function gambarValid(berkas) {
  const tipe = detectImageType(berkas)
  return tipe === 'image/jpeg' || tipe === 'image/png'
}

export async function fetchOfficialAppIcon(item, { fetchImpl = fetch, negara = 'id' } = {}) {
  const cari = await fetchImpl(`https://itunes.apple.com/lookup?id=${encodeURIComponent(String(item.trackId))}&country=${negara}`)
  if (!cari.ok) throw new Error(`Pencarian ke App Store gagal (${cari.status}).`)
  const data = await cari.json()
  const app = data?.results?.[0]
  if (!app?.artworkUrl512) throw new Error('Ikon tidak ditemukan di App Store.')
  if (Number(app.trackId) !== item.trackId || String(app.bundleId || '').toLowerCase() !== item.bundleId.toLowerCase()) {
    throw new Error('Aplikasi yang dikembalikan App Store tidak cocok dengan bundle resmi.')
  }
  const unduh = await fetchImpl(app.artworkUrl512)
  if (!unduh.ok) throw new Error(`Unduhan ikon gagal (${unduh.status}).`)
  const berkas = Buffer.from(await unduh.arrayBuffer())
  if (berkas.length < 20000) throw new Error('Berkas ikon terlalu kecil, kemungkinan bukan gambar.')
  if (!gambarValid(berkas)) throw new Error('Berkas yang diunduh bukan gambar yang valid.')
  const contentType = detectImageType(berkas)
  return { berkas, contentType, app }
}

// ponytail: satu gambar gagal tidak boleh membatalkan gambar lain, jadi tiap game dicatat sendiri.
export async function refreshGameIcons({ fetchImpl = fetch, folders = ['public/logo/game'], negara = 'id' } = {}) {
  const hasil = []
  for (const item of GAME_ICONS) {
    try {
      const { berkas, app } = await fetchOfficialAppIcon(item, { fetchImpl, negara })
      for (const folder of folders) {
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, `${item.slug}.jpg`), berkas)
      }
      hasil.push({ slug: item.slug, ok: true, nama: app.trackName, versi: app.version, bytes: berkas.length })
    } catch (error) {
      hasil.push({ slug: item.slug, ok: false, error: error?.message || String(error) })
    }
  }
  return hasil
}

function cocokMerekAktif(brandKey, activeBrands) {
  if (!activeBrands || activeBrands.length === 0) return true
  return activeBrands.some((raw) => {
    const nama = String(raw || '').trim().toLowerCase()
    if (!nama) return false
    if (nama === brandKey) return true
    return nama.startsWith(brandKey) && /^[\s(\-\/]/.test(nama.slice(brandKey.length))
  })
}

export async function refreshCatalogBrandIcons({ pool, fetchImpl = fetch, negara = 'id', activeBrands = [] } = {}) {
  if (!pool) return []
  let uploaded = new Set()
  try {
    const { rows } = await pool.query("SELECT brand_key FROM brand_logos WHERE source = 'upload'")
    uploaded = new Set(rows.map((r) => String(r.brand_key || '').toLowerCase()))
  } catch (err) {
    if (err?.code === '42P01') return []
    return []
  }

  const hasil = []
  for (const item of BRAND_ICONS) {
    if (!cocokMerekAktif(item.brandKey, activeBrands)) continue
    if (uploaded.has(item.brandKey)) continue
    try {
      const { berkas, contentType, app } = await fetchOfficialAppIcon(item, { fetchImpl, negara })
      await pool.query(
        `INSERT INTO brand_logos (brand_key, slug, content_type, image_data, source, updated_at)
         VALUES ($1, $2, $3, $4, 'appstore', now())
         ON CONFLICT (brand_key) DO UPDATE SET
           slug = EXCLUDED.slug,
           content_type = EXCLUDED.content_type,
           image_data = EXCLUDED.image_data,
           source = 'appstore',
           updated_at = now()
         WHERE brand_logos.source <> 'upload'`,
        [item.brandKey, item.slug, contentType, berkas]
      )
      hasil.push({ slug: item.slug, ok: true, nama: app.trackName, versi: app.version, bytes: berkas.length })
    } catch (error) {
      if (error?.code === '42P01') return hasil
      hasil.push({ slug: item.slug, ok: false, error: error?.message || String(error) })
    }
  }
  return hasil
}

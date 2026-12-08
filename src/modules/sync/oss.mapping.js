/**
 * Mapping layer OSS -> Syntrix.
 *
 * OSS memakai kosakata sendiri (status, region) yang tidak sama dengan enum /
 * master data Syntrix. Semua konversi dipusatkan di sini supaya:
 * - status OSS -> status customers Syntrix,
 * - region OSS -> region_name Syntrix (alias + fallback nama langsung),
 * - region yang belum ada di Syntrix otomatis ter-resolve di sync berikutnya
 *   setelah region dibuat (tidak ada cache lintas-run).
 */
const { env } = require('../../config/env');

// Status OSS yang diintegrasikan (keputusan user 2026-12-08).
const INTEGRATED_STATUSES = ['ACTIVE', 'FREEZE'];

// Status OSS -> public.customers.status enum.
// Hanya ACTIVE/FREEZE yang ditarik sync; sisanya tidak pernah di-insert,
// tapi pemetaan tetap didefinisikan agar payload mentah dapat dibaca.
const OSS_STATUS_MAP = {
  ACTIVE: 'active',
  FREEZE: 'suspend',
};

const DEFAULT_CUSTOMER_STATUS = 'prospect';

// Region OSS -> region_name Syntrix. Region tanpa alias tetap dicoba lewat
// nama langsung (lowercased) terhadap tabel public.regions.
const DEFAULT_REGION_ALIASES = {
  AMPANA: 'Sulawesi',
  BAHODOPI: 'Sulawesi',
  BUNTA: 'Sulawesi',
  KENDARI: 'Sulawesi',
  LUWUK: 'Sulawesi',
  MAKASSAR: 'Sulawesi',
  TENTENA: 'Sulawesi',
  BALI: 'Bali',
  BANTEN: 'Banten',
  JABAR: 'Jawa Barat',
  JABODETABEK: 'Jabodebek',
  JATENG: 'Jawa Tengah',
  JATIMBALINUSRA: 'Jawa Timur', // keputusan user 2026-12-08
  KALIMANTAN: 'Kalimantan', // region 'Kalimantan' dibuat via scripts/ensure-oss-regions.js
};

/**
 * Alias dari master data: setiap region Syntrix dapat menyimpan daftar nama
 * region OSS di `regions.custom_fields.oss_region_aliases` (array string).
 * Region baru yang dibuat dengan field ini otomatis menerima customer OSS-nya
 * pada sync berikutnya.
 * @param {Array<{region_name: string, custom_fields: object}>} regionRows
 */
function regionAliasesFromRegionRows(regionRows) {
  const aliases = {};
  for (const region of regionRows || []) {
    const list = region?.custom_fields?.oss_region_aliases;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = String(item || '').trim().toUpperCase();
      if (key) aliases[key] = region.region_name;
    }
  }
  return aliases;
}

// Priority: overrides dari DB (per region) > env JSON > default bawaan.
function loadRegionAliases(dbAliases = {}) {
  const merged = { ...DEFAULT_REGION_ALIASES };
  if (env.ossRegionAliases) {
    try {
      Object.assign(merged, JSON.parse(env.ossRegionAliases));
    } catch (_err) {
      console.warn('[oss] OSS_REGION_ALIASES invalid JSON, using defaults');
    }
  }
  return { ...merged, ...dbAliases };
}

function mapOssStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toUpperCase();
  if (s.startsWith('DISMANTLED')) return 'terminated';
  return OSS_STATUS_MAP[s] || DEFAULT_CUSTOMER_STATUS;
}

/**
 * Resolve region OSS ke id Syntrix.
 * @param {string} rawRegion
 * @param {Map<string,string>} regionNameToId  key: lowercased region_name
 * @param {Record<string,string>} aliases
 * @returns {{ regionId: string|null, targetName: string }}
 */
function resolveOssRegion(rawRegion, regionNameToId, aliases) {
  const raw = String(rawRegion || '').trim();
  const targetName = aliases[raw] || aliases[raw.toUpperCase()] || raw;
  const regionId = targetName ? regionNameToId.get(targetName.toLowerCase()) || null : null;
  return { regionId, targetName };
}

module.exports = {
  INTEGRATED_STATUSES,
  OSS_STATUS_MAP,
  DEFAULT_REGION_ALIASES,
  loadRegionAliases,
  regionAliasesFromRegionRows,
  mapOssStatus,
  resolveOssRegion,
};

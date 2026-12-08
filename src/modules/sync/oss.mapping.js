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

// public.customers.status CHECK constraint.
const CUSTOMER_STATUS_ENUM = ['prospect', 'active', 'suspend', 'inactive', 'terminated'];

// Kategori OSS (customer_type "Retail (...)" / "B2B (...)") -> master
// service_types Syntrix (by service_type_name). Override via env
// OSS_SERVICE_TYPE_MAP, mis. {"Retail":"Internet"}.
const DEFAULT_SERVICE_TYPE_MAP = {
  RETAIL: 'Internet',
  B2B: 'Metro Ethernet',
};

function loadServiceTypeMap() {
  const merged = { ...DEFAULT_SERVICE_TYPE_MAP };
  if (env.ossServiceTypeMap) {
    try {
      Object.assign(merged, JSON.parse(env.ossServiceTypeMap));
    } catch (_err) {
      console.warn('[oss] OSS_SERVICE_TYPE_MAP invalid JSON, using defaults');
    }
  }
  return merged;
}

/**
 * "Retail (idPlAy)" -> kategori "Retail"; "B2B (PT X)" -> "B2B".
 * Tanpa tanda kurung, seluruh teks dijadikan kategori.
 */
function parseOssCustomerType(raw) {
  const text = String(raw || '').trim();
  if (!text) return { category: '', name: '' };
  const match = text.match(/^([^(]+?)\s*(?:\((.*)\))?$/);
  const category = (match?.[1] || text).trim();
  const name = (match?.[2] || '').trim();
  return { category, name };
}

/**
 * Resolve service type OSS ke master Syntrix.
 * @param {string} rawCustomerType
 * @param {Map<string,string>} serviceTypesByName  lowercased name -> { id, name }
 * @param {Record<string,string>} serviceTypeMap
 */
function resolveOssServiceType(rawCustomerType, serviceTypesByName, serviceTypeMap) {
  const { category, name } = parseOssCustomerType(rawCustomerType);
  const targetName = serviceTypeMap[category.toUpperCase()] || serviceTypeMap[category];
  const master = targetName ? serviceTypesByName.get(String(targetName).toLowerCase()) : null;
  return {
    serviceTypeId: master?.id || null,
    serviceTypeName: master?.name || null,
    ossCategory: category || null,
    ossProvider: name || null,
  };
}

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

// ---------------------------------------------------------------------------
// Coordinate normalization.
// Syntrix rules: customers.latitude/longitude are numeric(10,7) -> the value
// must fit 3 integer digits, and geographically latitude is +-90, longitude
// +-180. Speculative repairs (scaling, swap) are only accepted when the result
// lands inside the (loose) Indonesia bounding box.
// ---------------------------------------------------------------------------
const COORDINATE_LIMITS = { latitude: 90, longitude: 180 };
const INDONESIA_BOUNDS = { latitude: [-11.5, 6.5], longitude: [94.5, 141.5] };

function parseNum(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

function within(value, [min, max]) {
  return value >= min && value <= max;
}

// "-7.201369 107.886785" / "-7.2,107.8" -> [lat, lon]
function splitPair(value) {
  const parts = String(value == null ? '' : value).trim().split(/[\s,;]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return [a, b];
}

// Values like "-7330276" (= -7.330276 * 1e6) or "122516180" are missing the
// decimal point. Only accept a scale whose result is plausible in Indonesia.
function repairScaledValue(value, kind) {
  if (Math.abs(value) <= COORDINATE_LIMITS[kind]) return value;
  const preferred = INDONESIA_BOUNDS[kind];
  for (let k = 1; k <= 7; k += 1) {
    const scaled = value / 10 ** k;
    if (within(scaled, preferred)) return scaled;
  }
  return null;
}

function normalizeCoordinates(rawLatitude, rawLongitude) {
  let latitude = parseNum(rawLatitude);
  let longitude = parseNum(rawLongitude);
  let fixed = false;

  // Combined "lat lon" string in one field: fill the missing counterpart.
  for (const raw of [rawLatitude, rawLongitude]) {
    if (parseNum(raw) != null) continue;
    const pair = splitPair(raw);
    if (!pair) continue;
    if (latitude == null && Math.abs(pair[0]) <= COORDINATE_LIMITS.latitude) {
      latitude = pair[0];
      fixed = true;
    }
    if (longitude == null && Math.abs(pair[1]) <= COORDINATE_LIMITS.longitude) {
      longitude = pair[1];
      fixed = true;
    }
  }

  // Swapped latitude/longitude.
  if (
    latitude != null && longitude != null &&
    Math.abs(latitude) > COORDINATE_LIMITS.latitude &&
    Math.abs(latitude) <= COORDINATE_LIMITS.longitude &&
    Math.abs(longitude) <= COORDINATE_LIMITS.latitude
  ) {
    [latitude, longitude] = [longitude, latitude];
    fixed = true;
  }

  const repairedLatitude = latitude == null ? null : repairScaledValue(latitude, 'latitude');
  const repairedLongitude = longitude == null ? null : repairScaledValue(longitude, 'longitude');
  if (
    (repairedLatitude != null && repairedLatitude !== latitude) ||
    (repairedLongitude != null && repairedLongitude !== longitude)
  ) {
    fixed = true;
  }

  return { latitude: repairedLatitude, longitude: repairedLongitude, fixed };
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
  CUSTOMER_STATUS_ENUM,
  DEFAULT_REGION_ALIASES,
  DEFAULT_SERVICE_TYPE_MAP,
  loadRegionAliases,
  loadServiceTypeMap,
  parseOssCustomerType,
  regionAliasesFromRegionRows,
  mapOssStatus,
  normalizeCoordinates,
  resolveOssRegion,
  resolveOssServiceType,
};

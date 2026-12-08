#!/usr/bin/env node
/**
 * Backfill regions.custom_fields.oss_region_aliases for existing regions.
 * Idempotent: merges aliases (union), keeps other custom_fields keys.
 *
 * Usage: node scripts/backfill-oss-region-aliases.js
 */
const { query: dbQuery, pool } = require('../src/config/db');

const REGION_ALIASES = {
  Bali: ['BALI'],
  Banten: ['BANTEN'],
  Jabodebek: ['JABODETABEK'],
  'Jawa Barat': ['JABAR'],
  'Jawa Tengah': ['JATENG'],
  'Jawa Timur': ['JATIMBALINUSRA'],
  Sulawesi: ['AMPANA', 'BAHODOPI', 'BUNTA', 'KENDARI', 'LUWUK', 'MAKASSAR', 'TENTENA'],
  // Head Office: tidak ada region OSS yang dipetakan.
};

(async () => {
  let updated = 0;
  for (const [regionName, aliases] of Object.entries(REGION_ALIASES)) {
    const res = await dbQuery('SELECT id, custom_fields FROM public.regions WHERE lower(region_name) = lower($1) LIMIT 1', [regionName]);
    if (!res.rows.length) {
      console.log(`[oss] region not found, skip: ${regionName}`);
      continue;
    }
    const region = res.rows[0];
    const current = region.custom_fields || {};
    const existing = Array.isArray(current.oss_region_aliases) ? current.oss_region_aliases : [];
    const merged = Array.from(new Set([...existing.map((v) => String(v).toUpperCase()), ...aliases]));
    if (JSON.stringify(merged) === JSON.stringify(existing)) {
      console.log(`[oss] unchanged: ${regionName} [${merged.join(', ')}]`);
      continue;
    }
    await dbQuery('UPDATE public.regions SET custom_fields = $2, updated_at = now() WHERE id = $1', [
      region.id,
      JSON.stringify({ ...current, oss_region_aliases: merged }),
    ]);
    updated += 1;
    console.log(`[oss] updated: ${regionName} [${merged.join(', ')}]`);
  }
  console.log(`[oss] done, ${updated} region(s) updated.`);
  await pool.end();
})().catch(async (err) => {
  console.error('[oss] fatal:', err.message);
  await pool.end();
  process.exit(1);
});

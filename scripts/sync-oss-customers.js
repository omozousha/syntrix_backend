#!/usr/bin/env node
/**
 * CLI sync OSS customers -> Syntrix.
 *
 * Usage:
 *   node scripts/sync-oss-customers.js                # preview (no DB writes)
 *   node scripts/sync-oss-customers.js --apply        # apply upserts
 *   node scripts/sync-oss-customers.js --status ACTIVE --region BANTEN
 *   node scripts/sync-oss-customers.js --max-pages 2 --dry-run
 *
 * Default: dry-run. `--apply` writes to the customers table.
 */
const { syncOssCustomers } = require('../src/modules/sync/oss.service');

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  const value = process.argv[idx + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

(async () => {
  const apply = process.argv.includes('--apply');
  const dryRun = !apply && process.argv.includes('--dry-run');
  const status = arg('status');
  const region = arg('region');
  const maxPages = Number(arg('max-pages', '0')) || undefined;
  const concurrency = Number(arg('concurrency', '0')) || undefined;
  // CLI runs are not time-boxed by default (unlike the HTTP endpoint).
  const maxDurationMs = Number(arg('max-duration-ms', '0'));
  const limit = Number(arg('page-size', '0')) || undefined;

  console.log('[oss] starting sync', JSON.stringify({ apply, dryRun: dryRun || !apply, status, region, maxPages, concurrency, maxDurationMs, limit }));

  const startedAt = Date.now();
  const summary = await syncOssCustomers({
    apply,
    dryRun: dryRun || !apply,
    status,
    region,
    maxPages,
    concurrency,
    maxDurationMs,
    limit,
  });
  summary.cli_elapsed_ms = Date.now() - startedAt;

  console.log('[oss] done:');
  console.log(JSON.stringify(summary, null, 2));

  if (summary.truncated) {
    console.log('[oss] WARNING: run truncated (duration/pages cap). Re-run with --max-pages or longer --max-duration-ms for full sync.');
  }
  if (!apply) {
    console.log('[oss] DRY RUN — no rows written. Add --apply to write.');
  }
  process.exit(0);
})().catch((err) => {
  console.error('[oss] fatal:', err.stack || err.message);
  process.exit(1);
});

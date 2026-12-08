/**
 * Daily OSS sync scheduler (05:00 WIB by default).
 *
 * - In-process timer: only when the backend runs as a long-lived server
 *   (disabled on Vercel serverless, where the process does not stay alive).
 * - On Vercel, use the Cron Job endpoint instead: GET/POST
 *   /api/v1/sync/oss-customers-cron with `Authorization: Bearer <CRON_SECRET>`.
 *
 * No new dependency: plain setTimeout loop aligned to the next 05:00.
 */
const { env } = require('../../config/env');

let timer = null;
let running = false;

function msUntilNextRun(now = new Date()) {
  const [hour, minute] = String(env.ossSyncScheduleTime || '05:00')
    .split(':')
    .map((v) => Number(v) || 0);
  const offsetMinutes = Number(env.ossSyncTimezoneOffsetMinutes) || 0;
  // Shift into the target timezone, compute the next local 05:00, shift back.
  const shifted = new Date(now.getTime() + offsetMinutes * 60 * 1000);
  const target = new Date(shifted);
  target.setUTCHours(hour, minute, 0, 0);
  if (target <= shifted) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime() - shifted.getTime();
}

async function runScheduledSync({ syncOssCustomers, reason = 'schedule' }) {
  if (running) {
    console.log(`[oss] skip ${reason} sync: previous run still in progress`);
    return;
  }
  running = true;
  const startedAt = new Date().toISOString();
  try {
    const summary = await syncOssCustomers({
      apply: true,
      status: '',
      region: '',
      recordJob: false, // no per-sync import_jobs on scheduled runs
    });
    console.log(
      `[oss] ${reason} sync done ${startedAt}: created=${summary.created} updated=${summary.updated} ` +
        `removed=${summary.reconciled_removed} ports_freed=${summary.ports_freed} ` +
        `unresolved=${summary.unresolved_regions.join(',') || '-'} truncated=${summary.truncated}`
    );
    return summary;
  } catch (error) {
    console.error(`[oss] ${reason} sync failed:`, error.message);
    return null;
  } finally {
    running = false;
  }
}

function startOssSyncScheduler({ syncOssCustomers }) {
  if (!env.ossSyncScheduleEnabled) return;
  // Vercel/serverless: process is not long-lived -> use the cron endpoint.
  if (process.env.VERCEL === '1') {
    console.log('[oss] scheduler skipped on Vercel; use /api/v1/sync/oss-customers-cron');
    return;
  }
  if (timer) return;

  const schedule = () => {
    const delay = msUntilNextRun();
    console.log(`[oss] next customer sync in ${Math.round(delay / 60000)} min (${env.ossSyncScheduleTime} local, offset ${env.ossSyncTimezoneOffsetMinutes})`);
    timer = setTimeout(async () => {
      await runScheduledSync({ syncOssCustomers });
      schedule();
    }, delay);
    timer.unref?.();
  };

  schedule();
}

module.exports = { startOssSyncScheduler, runScheduledSync, msUntilNextRun };

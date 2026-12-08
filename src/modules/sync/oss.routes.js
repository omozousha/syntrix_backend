const express = require('express');
const { authenticate, requireRole } = require('../../middleware/auth.middleware');
const { createHttpError } = require('../../utils/httpError');
const { sendSuccess } = require('../../utils/response');
const { env } = require('../../config/env');
const { syncOssCustomers } = require('./oss.service');
const { runScheduledSync } = require('./oss.scheduler');

const ossSyncRouter = express.Router();

const ALLOWED_OSS_STATUSES = new Set(['ACTIVE', 'FREEZE']);

// POST /api/v1/sync/oss-customers
// Body: { apply?: boolean, dryRun?: boolean, status?: 'ACTIVE'|'FREEZE' (comma-separated), region?: string }
// Default: preview (apply=false, dryRun=true) — no DB writes.
// Integrasi hanya ACTIVE + FREEZE; customer yang keluar dari status itu
// direkonsiliasi (terminated + port ODP dilepas) saat apply.
ossSyncRouter.post('/oss-customers', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const { apply = false, dryRun = !apply, status = '', region = '' } = req.body || {};

    const requestedStatuses = String(status)
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (requestedStatuses.some((s) => !ALLOWED_OSS_STATUSES.has(s))) {
      throw createHttpError(400, `status hanya mendukung: ${[...ALLOWED_OSS_STATUSES].join(', ')}`);
    }

    const summary = await syncOssCustomers({
      apply: Boolean(apply),
      dryRun: Boolean(dryRun),
      status: String(status).toUpperCase() || '',
      region: String(region).trim(),
      actorUserId: req.auth.appUser.id,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, summary, summary.apply ? 'OSS customer sync applied' : 'OSS customer sync preview', 200);
  } catch (error) {
    return next(error);
  }
});

// GET|POST /api/v1/sync/oss-customers-cron
// Dipanggil oleh Vercel Cron (atau cron eksternal) dengan
// Authorization: Bearer <CRON_SECRET>. Menjalankan sync ACTIVE+FREEZE penuh.
ossSyncRouter.all('/oss-customers-cron', async (req, res, next) => {
  try {
    if (!env.cronSecret) {
      throw createHttpError(500, 'CRON_SECRET is not configured on the server');
    }
    const authHeader = req.headers.authorization || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!provided || provided !== env.cronSecret) {
      throw createHttpError(401, 'Invalid cron secret');
    }

    const summary = await runScheduledSync({ syncOssCustomers, reason: 'cron' });
    if (!summary) {
      return sendSuccess(res, { started: false, reason: 'sync_failed_or_running' }, 'OSS sync did not complete', 200);
    }
    return sendSuccess(res, summary, 'OSS customer sync completed', 200);
  } catch (error) {
    return next(error);
  }
});

module.exports = { ossSyncRouter };

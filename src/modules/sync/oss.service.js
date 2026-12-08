const axios = require('axios');
const { env } = require('../../config/env');
const { query: dbQuery } = require('../../config/db');
const { createAuditLog } = require('../../shared/audit.service');
const { insertImportJob, updateImportJob } = require('../import/import.service');
const {
  INTEGRATED_STATUSES,
  loadRegionAliases,
  loadServiceTypeMap,
  regionAliasesFromRegionRows,
  mapOssStatus,
  normalizeCoordinates,
  resolveOssRegion,
  resolveOssServiceType,
} = require('./oss.mapping');

const OSS_BASE = env.ossApiBaseUrl.replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// OSS client (read-only). Token cached until ~30s before expiry.
// ---------------------------------------------------------------------------
let cachedToken = null;
let tokenExpiresAt = 0;

async function login() {
  const { data } = await axios.post(`${OSS_BASE}/v1/user/login`, {
    username: env.ossApiUsername,
    password: env.ossApiPassword,
  }, { timeout: 15000 });
  const token = data?.data?.token;
  if (!token) {
    throw new Error('OSS login response missing token');
  }
  // JWT exp claim (seconds) -> absolute ms, fallback 30 min.
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    tokenExpiresAt = (Number(payload.exp) || 0) * 1000;
  } catch (_err) {
    tokenExpiresAt = Date.now() + 30 * 60 * 1000;
  }
  cachedToken = token;
  return token;
}

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 30000) {
    return cachedToken;
  }
  return login();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// OSS rate-limits with 429 on parallel scans. Back off exponentially and
// retry a bounded number of times before reporting the page as failed.
const OSS_MAX_RETRIES = 5;
const OSS_REQUEST_SPACING_MS = 150;

async function fetchCustomersPage({ page, limit, status, region }) {
  const params = { page, limit };
  if (status) params.status = status;
  if (region) params.region = region;

  let lastError = null;
  for (let attempt = 0; attempt <= OSS_MAX_RETRIES; attempt += 1) {
    if (attempt > 0) {
      await sleep(Math.min(15000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500));
    }
    try {
      const token = await getToken();
      // Small spacing between requests keeps the OSS limiter happy.
      await sleep(OSS_REQUEST_SPACING_MS);
      const { data } = await axios.get(`${OSS_BASE}/v1/customers/list/oldversion`, {
        params,
        headers: { Authorization: `Bearer ${token}` },
        timeout: 20000,
      });
      if (!data?.status || !data?.data) {
        throw new Error(`OSS customers list failed: ${data?.message || 'unknown'}`);
      }
      return data.data;
    } catch (err) {
      lastError = err;
      const code = err.response?.status;
      const retryable = code === 429 || code === 503 || code === 504 || !code;
      if (!retryable) break;
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Mapping OSS item -> Syntrix customer row draft.
// ---------------------------------------------------------------------------
function mapOssItem(item) {
  const rawAddress = item.address || {};
  const status = mapOssStatus(item.status);
  // Auto-fix koordinat kotor dari OSS mengikuti ketentuan Syntrix
  // (numeric(10,7), lat ±90, lon ±180, repair hanya jika masuk Indonesia).
  const { latitude, longitude, fixed: coordinatesFixed } = normalizeCoordinates(
    rawAddress.latitude,
    rawAddress.longitude,
  );

  const row = {
    customer_number: String(item.cid || '').trim(),
    customer_name: String(item.customer_name || '').trim(),
    status,
    service_type: String(item.customer_type || '').trim() || null,
    region_alias: String(item.region || '').trim(),
    pop_name: String(item.pop_name || '').trim() || null,
    address: String(rawAddress.address || '').trim() || null,
    province: String(rawAddress.province || '').trim() || null,
    city: String(rawAddress.city || '').trim() || null,
    zipcode: String(rawAddress.zipcode || '').trim() || null,
    longitude,
    latitude,
    contract_end: String(item.contract_end || '').trim() || null,
    oss_raw: {
      status: item.status ?? null,
      customer_type: item.customer_type ?? null,
      region: item.region ?? null,
      pop_name: item.pop_name ?? null,
      contract_end: item.contract_end ?? null,
      cid: item.cid ?? null,
      address: rawAddress,
      coordinates_auto_fixed: coordinatesFixed,
    },
  };
  return row;
}

// ---------------------------------------------------------------------------
// Resolve region/pop references against Syntrix master data.
// Sengaja tanpa cache lintas-run: region yang baru dibuat di Syntrix langsung
// ter-resolve pada sync berikutnya.
// ---------------------------------------------------------------------------
async function resolveRegionMap() {
  const res = await dbQuery('SELECT id, region_name, custom_fields FROM public.regions');
  const map = new Map(res.rows.map((r) => [r.region_name.toLowerCase(), r.id]));
  return { map, rows: res.rows };
}

async function resolveReferences(rows) {
  const { map: regionMap, rows: regionRows } = await resolveRegionMap();
  const aliases = loadRegionAliases(regionAliasesFromRegionRows(regionRows));

  const serviceTypeRes = await dbQuery('SELECT id, service_type_name FROM public.service_types WHERE deleted_at IS NULL');
  const serviceTypesByName = new Map(
    serviceTypeRes.rows.map((r) => [r.service_type_name.toLowerCase(), { id: r.id, name: r.service_type_name }]),
  );
  const serviceTypeMap = loadServiceTypeMap();

  const resolved = [];
  // Raw region OSS -> jumlah customer + region target yang belum ada.
  const unresolved = new Map();
  const unresolvedServiceTypes = new Map();

  for (const row of rows) {
    const { regionId, targetName } = resolveOssRegion(row.region_alias, regionMap, aliases);
    if (!regionId) {
      const entry = unresolved.get(row.region_alias) || { count: 0, target_region_name: targetName || null };
      entry.count += 1;
      unresolved.set(row.region_alias, entry);
      continue;
    }

    const service = resolveOssServiceType(row.service_type, serviceTypesByName, serviceTypeMap);
    if (!service.serviceTypeId) {
      const key = row.service_type || '(empty)';
      unresolvedServiceTypes.set(key, (unresolvedServiceTypes.get(key) || 0) + 1);
    }

    // POP matching sengaja dimatikan: relasi customer berbasis region.
    resolved.push({
      ...row,
      region_id: regionId,
      pop_id: null,
      service_type_id: service.serviceTypeId,
      service_type_name: service.serviceTypeName,
      oss_service_category: service.ossCategory,
      oss_service_provider: service.ossProvider,
    });
  }

  return {
    rows: resolved,
    unresolvedRegions: [...unresolved.keys()],
    unresolvedRegionDetails: [...unresolved.entries()].map(([region, info]) => ({
      oss_region: region,
      target_region_name: info.target_region_name,
      customer_count: info.count,
    })),
    unresolvedServiceTypes: [...unresolvedServiceTypes.entries()].map(([type, count]) => ({
      oss_customer_type: type,
      customer_count: count,
    })),
  };
}

// ---------------------------------------------------------------------------
// Upsert: select existing by customer_number, then insert/update with diff.
// ---------------------------------------------------------------------------
function buildCustomerRow(row, existing = null) {
  const customFields = {
    ...(existing?.custom_fields || {}),
    ...(row.oss_raw
      ? {
          oss: {
            ...row.oss_raw,
            service_category: row.oss_service_category,
            service_provider: row.oss_service_provider,
          },
        }
      : {}),
  };
  const tags = Array.from(new Set([...(existing?.tags || []), 'oss-synced']));
  return {
    customer_number: row.customer_number,
    customer_name: row.customer_name,
    status: row.status,
    service_type_id: row.service_type_id || null,
    service_type: row.service_type_name || null,
    region_id: row.region_id,
    pop_id: row.pop_id || null,
    address: row.address,
    province: row.province,
    city: row.city,
    longitude: row.longitude,
    latitude: row.latitude,
    tags,
    custom_fields: customFields,
  };
}

function customerEquals(existing, row) {
  const c = (v) => (v == null ? null : String(v).trim().toLowerCase());
  return (
    c(existing.customer_name) === c(row.customer_name) &&
    c(existing.status) === c(row.status) &&
    c(existing.service_type_id) === c(row.service_type_id || null) &&
    c(existing.service_type) === c(row.service_type_name || null) &&
    c(existing.region_id) === c(row.region_id) &&
    c(existing.pop_id) === c(row.pop_id || null) &&
    c(existing.address) === c(row.address) &&
    c(existing.province) === c(row.province) &&
    c(existing.city) === c(row.city) &&
    Number(existing.longitude) === Number(row.longitude ?? null) &&
    Number(existing.latitude) === Number(row.latitude ?? null)
  );
}

async function upsertCustomers(rows, { dryRun = false } = {}) {
  if (!rows.length) return { created: 0, updated: 0, skipped: 0 };

  // A CID can repeat across pages (the OSS paging moves while scanning), so
  // keep the last occurrence per customer_number to avoid duplicate inserts.
  rows = [...new Map(rows.map((row) => [row.customer_number, row])).values()];

  const existingByNumber = new Map();
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500).map((r) => r.customer_number);
    const res = await dbQuery(
      `SELECT id, customer_number, customer_name, status, service_type_id, service_type, region_id, pop_id,
              address, province, city, longitude, latitude, tags, custom_fields
         FROM public.customers
        WHERE customer_number = ANY($1)`,
      [chunk]
    );
    for (const row of res.rows) {
      existingByNumber.set(row.customer_number, row);
    }
  }

  const inserts = [];
  const updates = [];
  let skipped = 0;

  for (const row of rows) {
    const existing = existingByNumber.get(row.customer_number);
    const build = buildCustomerRow(row, existing);
    if (!existing) {
      inserts.push(build);
    } else if (customerEquals(existing, row)) {
      skipped += 1;
    } else {
      updates.push({ id: existing.id, ...build });
    }
  }

  if (dryRun) {
    return { created: inserts.length, updated: updates.length, skipped };
  }

  const COLS =
    `(customer_number, customer_name, status, service_type_id, service_type, region_id, pop_id,
      address, province, city, longitude, latitude, tags, custom_fields)`;
  const X =
    `AS x(customer_number text, customer_name text, status text, service_type_id uuid, service_type text,
         region_id uuid, pop_id uuid, address text, province text, city text,
         longitude numeric, latitude numeric, tags text[], custom_fields jsonb)`;
  const SEL =
    `SELECT customer_number, customer_name, status, service_type_id, service_type, region_id, pop_id,
            address, province, city, longitude, latitude, tags, custom_fields
       FROM jsonb_to_recordset($1::jsonb) ${X}`;

  let created = 0;
  let updated = 0;
  for (let i = 0; i < inserts.length; i += 500) {
    const chunk = inserts.slice(i, i + 500);
    const res = await dbQuery(
      `INSERT INTO public.customers ${COLS} ${SEL}`,
      [JSON.stringify(chunk)]
    );
    created += Number(res.rowCount || 0);
  }

  for (let i = 0; i < updates.length; i += 500) {
    const chunk = updates.slice(i, i + 500);
    const res = await dbQuery(
      `UPDATE public.customers c
          SET customer_name = x.customer_name, status = x.status,
              service_type_id = x.service_type_id, service_type = x.service_type,
              region_id = x.region_id,
              pop_id = x.pop_id, address = x.address, province = x.province,
              city = x.city, longitude = x.longitude, latitude = x.latitude,
              tags = x.tags, custom_fields = x.custom_fields, updated_at = now()
         FROM jsonb_to_recordset($1::jsonb)
              AS x(id uuid, customer_name text, status text, service_type_id uuid, service_type text,
                   region_id uuid, pop_id uuid, address text, province text, city text,
                   longitude numeric, latitude numeric, tags text[], custom_fields jsonb)
        WHERE c.id = x.id`,
      [JSON.stringify(chunk)]
    );
    updated += Number(res.rowCount || 0);
  }

  return { created, updated, skipped };
}

// ---------------------------------------------------------------------------
// Orchestration: fetch pages with bounded concurrency, then upsert.
// ---------------------------------------------------------------------------
async function fetchAllPages({ limit, statuses, region, maxPages, concurrency, maxDurationMs }) {
  const start = Date.now();
  const items = [];
  const pageErrors = [];
  let pagesFetched = 0;
  let totalPages = 0;
  let truncated = false;

  for (const status of statuses) {
    if (truncated) break;
    let first;
    try {
      first = await fetchCustomersPage({ page: 1, limit, status, region });
    } catch (err) {
      pageErrors.push(`${status || 'ALL'} page 1: ${err.message}`);
      continue;
    }
    const statusTotalPages = Math.min(first.pagination?.totalPages ?? 1, maxPages);
    totalPages += statusTotalPages;
    items.push(...(first.items || []));
    pagesFetched += 1;

    let nextPage = 2;
    const worker = async () => {
      while (true) {
        if (truncated) return;
        if (maxDurationMs && Date.now() - start > maxDurationMs) {
          truncated = true;
          return;
        }
        const p = nextPage++;
        if (p > statusTotalPages) return;
        try {
          const data = await fetchCustomersPage({ page: p, limit, status, region });
          items.push(...(data.items || []));
          pagesFetched += 1;
        } catch (err) {
          pageErrors.push(`${status || 'ALL'} page ${p}: ${err.message}`);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  }

  return {
    items,
    pagesFetched,
    totalPages,
    truncated,
    pageErrors,
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Reconciliation: customer OSS yang tidak lagi ACTIVE/FREEZE (mis. jadi
// DISMANTLED/CANCELED) → status 'terminated' + lepas dari port ODP.
// ---------------------------------------------------------------------------
// Port ODP dianggap tersemat hanya untuk customer berstatus 'active'.
// Customer 'suspend' (FREEZE) / 'terminated' (DISMANTLED dkk.) dilepas.
const PORT_RELEASE_STATUSES = ['suspend', 'terminated'];

async function countReconcileCandidates(activeCids) {
  if (!activeCids.length) return { removed: 0, portsToFree: 0 };
  const removedRes = await dbQuery(
    `SELECT count(*)::int AS n
       FROM public.customers
      WHERE 'oss-synced' = ANY(tags)
        AND status IN ('active', 'suspend')
        AND customer_number <> ALL($1)`,
    [activeCids]
  );
  const portRes = await dbQuery(
    `SELECT count(*)::int AS n
       FROM public.device_ports p
      WHERE p.customer_id IN (
        SELECT id FROM public.customers
         WHERE 'oss-synced' = ANY(tags)
           AND status = ANY($1)
      )`,
    [PORT_RELEASE_STATUSES]
  );
  return { removed: removedRes.rows[0].n, portsToFree: portRes.rows[0].n };
}

async function applyReconcileRemoved(activeCids) {
  if (!activeCids.length) return { removed: 0, portsFreed: 0 };
  const updateRes = await dbQuery(
    `UPDATE public.customers c
        SET status = 'terminated', updated_at = now()
       FROM (
         SELECT id FROM public.customers
          WHERE 'oss-synced' = ANY(tags)
            AND status IN ('active', 'suspend')
            AND customer_number <> ALL($1)
       ) gone
      WHERE c.id = gone.id`,
    [activeCids]
  );
  const removed = Number(updateRes.rowCount || 0);
  const portRes = await dbQuery(
    `UPDATE public.device_ports p
        SET customer_id = NULL, ont_device_id = NULL, occupied_at = NULL
      WHERE p.customer_id IN (
        SELECT id FROM public.customers
         WHERE 'oss-synced' = ANY(tags)
           AND status = ANY($1)
      )`,
    [PORT_RELEASE_STATUSES]
  );
  return { removed, portsFreed: Number(portRes.rowCount || 0) };
}

async function syncOssCustomers(options = {}) {
  const {
    apply = false,
    dryRun = false,
    status = '',
    region = '',
    maxPages = env.ossSyncMaxPages,
    concurrency = env.ossSyncConcurrency,
    maxDurationMs = env.ossSyncMaxDurationMs,
    limit = Math.min(env.ossSyncPageSize, 100),
    recordJob = true,
  } = options;

  const statuses = status
    ? String(status).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : INTEGRATED_STATUSES;

  const fetch = await fetchAllPages({ limit, statuses, region, maxPages, concurrency, maxDurationMs });

  const mapped = fetch.items.map(mapOssItem).filter((row) => row.customer_number !== '');
  const { rows, unresolvedRegions, unresolvedRegionDetails, unresolvedServiceTypes } = await resolveReferences(mapped);

  let created = 0;
  let updated = 0;
  let skipped = 0;
  if ((apply || dryRun) && rows.length) {
    const result = await upsertCustomers(rows, { dryRun });
    created = result.created;
    updated = result.updated;
    skipped = result.skipped;
  }

  // Reconcile removals: hanya dihitung/dijalankan untuk status integrasi saja
  // (ACTIVE/FREEZE). Bila status filter custom dipakai, skip reconcile.
  const reconcileIntegrated = statuses.every((s) => INTEGRATED_STATUSES.includes(s));
  const safeToReconcile = reconcileIntegrated && !fetch.truncated && fetch.pageErrors.length === 0;
  let reconciledRemoved = 0;
  let portsFreed = 0;
  if ((apply || dryRun) && safeToReconcile) {
    const activeCids = rows.map((r) => r.customer_number);
    if (apply) {
      const rec = await applyReconcileRemoved(activeCids);
      reconciledRemoved = rec.removed;
      portsFreed = rec.portsFreed;
    } else {
      const counts = await countReconcileCandidates(activeCids);
      reconciledRemoved = counts.removed;
      portsFreed = counts.portsToFree;
    }
  }

  const summary = {
    source: 'oss-api',
    apply,
    dry_run: dryRun,
    filters: { status: statuses.join(','), region: region || null },
    integrated_statuses: reconcileIntegrated ? INTEGRATED_STATUSES : null,
    reconcile_applied: safeToReconcile && (apply || dryRun),
    total_items: fetch.items.length,
    pages_fetched: fetch.pagesFetched,
    total_pages: fetch.totalPages,
    truncated: fetch.truncated,
    page_errors: fetch.pageErrors,
    unresolved_regions: unresolvedRegions,
    unresolved_region_details: unresolvedRegionDetails,
    unresolved_service_types: unresolvedServiceTypes,
    mapped_rows: rows.length,
    created,
    updated,
    skipped_same: skipped,
    reconciled_removed: reconciledRemoved,
    ports_freed: portsFreed,
    elapsed_ms: fetch.elapsedMs,
  };

  if (apply && recordJob) {
    try {
      const job = await insertImportJob({
        entity_type: 'customers',
        // import_jobs.source_format only allows file formats; the OSS origin
        // is recorded in mapping_config/summary instead.
        source_format: 'json',
        status: 'completed',
        total_rows: fetch.items.length,
        success_rows: created + updated,
        failed_rows: unresolvedRegions.length + fetch.pageErrors.length,
        mapping_config: { source: 'oss-api', filters: summary.filters },
        summary,
      });
      await updateImportJob(job.id, { summary });
      summary.import_job_id = job.id;
      await createAuditLog({
        actorUserId: options.actorUserId || null,
        actionName: 'sync:oss:apply',
        entityType: 'customers',
        afterData: summary,
        ipAddress: options.ipAddress || null,
        userAgent: options.userAgent || null,
      });
    } catch (err) {
      console.warn('[oss] failed to record sync audit/import job:', err.message);
    }
  }

  return summary;
}

module.exports = {
  syncOssCustomers,
  mapOssItem,
  upsertCustomers,
  fetchCustomersPage,
  resolveReferences,
};

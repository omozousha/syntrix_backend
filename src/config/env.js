const dotenv = require('dotenv');

dotenv.config();

function toNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toCsvList(value, fallback = '') {
  const source = value == null || value === '' ? fallback : value;
  return String(source)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function toCorsOrigins(value) {
  return Array.from(new Set([
    ...toCsvList(value, 'http://localhost:3000,http://localhost:3001,http://127.0.0.1:3000,https://syntrix.vercel.app,https://syntrix-one.vercel.app'),
    'http://localhost', 'https://localhost', 'capacitor://localhost',
    'http://localhost:3000', 'http://localhost:3001', 'http://127.0.0.1:3000',
    'https://syntrix.vercel.app',
  ]));
}

/**
 * Merge the env-var whitelist with the built-in fallback so that
 * an old Vercel deployment variable (e.g. IMPORT_ALLOWED_ENTITIES_ADMIN=devices,pops,projects,regions)
 * cannot silently block a newly-added core entity like `customers`.
 */
function ensureCoreEntities(envName, fallback) {
  const envList = toCsvList(process.env[envName]);
  if (!envList.length) return toCsvList(fallback);
  const allowed = new Set(envList);
  for (const item of toCsvList(fallback)) {
    allowed.add(item);
  }
  return Array.from(allowed);
}

function toBoolean(value, fallback) {
  if (value == null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function getRequired(name, fallback) {
  const value = process.env[name] || fallback;

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

const env = {
  port: toNumber(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  serveTestUi: toBoolean(process.env.SERVE_TEST_UI, (process.env.NODE_ENV || 'development') !== 'production'),
  corsOrigins: toCorsOrigins(process.env.CORS_ORIGINS),
  apiBodyLimit: process.env.API_BODY_LIMIT || '10mb',
  defaultStorageBucket: process.env.DEFAULT_STORAGE_BUCKET || 'default',
  maxUploadSizeMb: toNumber(process.env.MAX_UPLOAD_SIZE_MB, 25),
  imageUploadMaxSizeMb: toNumber(process.env.IMAGE_UPLOAD_MAX_SIZE_MB, 5),
  authRateLimitWindowMs: toNumber(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  authRateLimitMax: toNumber(process.env.AUTH_RATE_LIMIT_MAX, 25),
  apiRateLimitWindowMs: toNumber(process.env.API_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  apiRateLimitMax: toNumber(process.env.API_RATE_LIMIT_MAX, 500),
  importMaxRows: toNumber(process.env.IMPORT_MAX_ROWS, 2000),
  importAllowedEntitiesAdmin: ensureCoreEntities('IMPORT_ALLOWED_ENTITIES_ADMIN', 'devices,pops,projects,regions,customers'),
  importAllowedEntitiesUserAllRegion: ensureCoreEntities('IMPORT_ALLOWED_ENTITIES_USER_ALL_REGION', 'devices,pops,projects,customers'),
  importAllowedEntitiesUserRegion: toCsvList(process.env.IMPORT_ALLOWED_ENTITIES_USER_REGION, 'devices,pops'),
  bootstrapAdminSecret: process.env.BOOTSTRAP_ADMIN_SECRET || '',
  validationWorkflowEnabled: toBoolean(process.env.VALIDATION_WORKFLOW_ENABLED, true),
  validationWorkflowAllowedRegionIds: toCsvList(process.env.VALIDATION_WORKFLOW_ALLOWED_REGION_IDS, ''),
  validationNotificationUrgentAfterHours: toNumber(process.env.VALIDATION_NOTIFICATION_URGENT_AFTER_HOURS, 8),
  fcmEnabled: toBoolean(process.env.FCM_ENABLED, false),
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID || '',
  firebaseClientEmail: process.env.FIREBASE_CLIENT_EMAIL || '',
  firebasePrivateKey: process.env.FIREBASE_PRIVATE_KEY || '',
  firebaseServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
  firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
  firebaseWebApiKey: process.env.FIREBASE_WEB_API_KEY || '',
  r2AccountId: process.env.R2_ACCOUNT_ID || '',
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID || '',
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  r2BucketName: process.env.R2_BUCKET_NAME || 'syntrix-storage',
  r2PublicUrl: process.env.R2_PUBLIC_URL || '',
  databaseUrl: process.env.DATABASE_URL || '',
  ossApiBaseUrl: process.env.OSS_API_BASE_URL || 'https://apioss.supercorridor.co.id',
  ossApiUsername: process.env.OSS_API_USERNAME || '',
  ossApiPassword: process.env.OSS_API_PASSWORD || '',
  ossSyncPageSize: toNumber(process.env.OSS_SYNC_PAGE_SIZE, 100),
  ossSyncConcurrency: toNumber(process.env.OSS_SYNC_CONCURRENCY, 4),
  ossSyncMaxDurationMs: toNumber(process.env.OSS_SYNC_MAX_DURATION_MS, 40000),
  ossSyncMaxPages: toNumber(process.env.OSS_SYNC_MAX_PAGES, 3000),
  ossRegionAliases: process.env.OSS_REGION_ALIASES || '',
  ossServiceTypeMap: process.env.OSS_SERVICE_TYPE_MAP || '',
  ossSyncScheduleEnabled: toBoolean(process.env.OSS_SYNC_SCHEDULE_ENABLED, true),
  ossSyncScheduleTime: process.env.OSS_SYNC_SCHEDULE_TIME || '05:00',
  // WIB (UTC+7) = 420
  ossSyncTimezoneOffsetMinutes: toNumber(process.env.OSS_SYNC_TIMEZONE_OFFSET_MINUTES, 420),
  cronSecret: process.env.CRON_SECRET || '',
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: toNumber(process.env.SMTP_PORT, 587),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: process.env.SMTP_FROM || 'Syntrix One <widedune@msgwing.com>',
  smtpSecure: toBoolean(process.env.SMTP_SECURE, false),
};

module.exports = { env };

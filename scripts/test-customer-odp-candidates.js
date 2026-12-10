/**
 * test-customer-odp-candidates.js
 * Customer list filtering for ODP field validation.
 *
 * CODP-01: without_odp_port=true adds NOT EXISTS on active ODP ports
 * CODP-02: param absent keeps the plain region-scoped query
 * CODP-03: region scoping for validator still applies alongside the exclusion
 */

const { getResourceConfig } = require('../src/modules/resource/resource.registry');
const { buildWhereClause } = require('../src/shared/resource.service');

const customersConfig = getResourceConfig('customers');

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function pass(id, msg) { console.log(`  ✅ ${id} PASSED — ${msg}`); }

const validatorAuth = { role: 'user_region', regions: ['11111111-1111-4111-8111-111111111111'] };
const adminAuth = { role: 'admin', regions: [] };

// CODP-01
{
  const { whereSql } = buildWhereClause(customersConfig, { without_odp_port: 'true' }, adminAuth);
  assert(whereSql.includes('NOT EXISTS'), 'NOT EXISTS must be present');
  assert(whereSql.includes('odp_port.customer_id = customers.id'), 'exclusion must join on customers.id');
  assert(whereSql.includes('odp_port.is_active'), 'only active ports count');
  assert(whereSql.includes('odp_port.deleted_at IS NULL'), 'soft-deleted ports must not count');
  pass('CODP-01', 'without_odp_port=true excludes customers on active ODP ports');
}

// CODP-02
{
  const { whereSql } = buildWhereClause(customersConfig, {}, adminAuth);
  assert(!whereSql.includes('NOT EXISTS'), 'exclusion must not apply without the param');
  assert(whereSql === '', `expected no conditions, got: ${whereSql}`);
  const withRegion = buildWhereClause(customersConfig, { region_id: '22222222-2222-4222-8222-222222222222' }, adminAuth);
  assert(withRegion.whereSql.includes('region_id = $1'), 'region filter still works');
  pass('CODP-02', 'param absent keeps the plain query');
}

// CODP-03
{
  const { whereSql } = buildWhereClause(
    customersConfig,
    { without_odp_port: 'true', region_id: '22222222-2222-4222-8222-222222222222' },
    validatorAuth
  );
  assert(whereSql.includes('region_id = $1'), 'explicit region filter');
  assert(whereSql.includes('region_id = ANY($2::uuid[])'), 'validator region scope');
  assert(whereSql.includes('NOT EXISTS'), 'exclusion present');
  const regionIdx = whereSql.indexOf('region_id = $1');
  const scopeIdx = whereSql.indexOf('region_id = ANY($2::uuid[])');
  const excludeIdx = whereSql.indexOf('NOT EXISTS');
  assert(regionIdx >= 0 && regionIdx < scopeIdx && scopeIdx < excludeIdx, `conditions out of order: ${whereSql}`);
  pass('CODP-03', 'validator region scoping composes with the exclusion');
}

// Param is not a filter key: it must never be pushed into SQL as a column.
{
  const { whereSql } = buildWhereClause(customersConfig, { without_odp_port: 'false' }, adminAuth);
  assert(!whereSql.includes('without_odp_port'), 'param must not leak as a column condition');
  pass('CODP-04', 'without_odp_port=false is a no-op');
}

console.log('\n=== CUSTOMER ODP CANDIDATE FILTER TESTS PASSED ===');

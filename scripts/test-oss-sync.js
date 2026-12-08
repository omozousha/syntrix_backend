#!/usr/bin/env node
/**
 * Self-checks for OSS -> Syntrix mapping layer (offline).
 * Run: npm run test:oss-sync
 */
const assert = require('assert');
const {
  mapOssStatus,
  resolveOssRegion,
  loadRegionAliases,
  regionAliasesFromRegionRows,
  parseOssCustomerType,
  resolveOssServiceType,
  loadServiceTypeMap,
} = require('../src/modules/sync/oss.mapping');
const { mapOssItem } = require('../src/modules/sync/oss.service');

function testStatusMapping() {
  assert.strictEqual(mapOssStatus('ACTIVE'), 'active');
  assert.strictEqual(mapOssStatus('FREEZE'), 'suspend');
  assert.strictEqual(mapOssStatus('DISMANTLED'), 'terminated');
  assert.strictEqual(mapOssStatus('DISMANTLED2'), 'terminated');
  assert.strictEqual(mapOssStatus('CANCELED'), 'prospect');
  assert.strictEqual(mapOssStatus('CREATED'), 'prospect');
  assert.strictEqual(mapOssStatus('QUOTATION'), 'prospect');
  assert.strictEqual(mapOssStatus(''), 'prospect');
  console.log('ok status mapping');
}

function testRegionMapping() {
  const aliases = loadRegionAliases();
  const regionMap = new Map([
    ['sulawesi', 'uuid-sulawesi'],
    ['jawa timur', 'uuid-jatim'],
    ['kalimantan', 'uuid-kalimantan'],
  ]);

  // Alias eksplisit
  assert.deepStrictEqual(resolveOssRegion('BAHODOPI', regionMap, aliases), { regionId: 'uuid-sulawesi', targetName: 'Sulawesi' });
  assert.deepStrictEqual(resolveOssRegion('JATIMBALINUSRA', regionMap, aliases), { regionId: 'uuid-jatim', targetName: 'Jawa Timur' });
  // Fallback nama langsung (tanpa alias): begitu region dibuat, langsung ketemu
  assert.deepStrictEqual(resolveOssRegion('Kalimantan', regionMap, aliases), { regionId: 'uuid-kalimantan', targetName: 'Kalimantan' });
  // Region belum ada -> null, tapi target name tetap dilaporkan
  assert.deepStrictEqual(resolveOssRegion('KALIMANTAN_NEW', regionMap, aliases), { regionId: null, targetName: 'KALIMANTAN_NEW' });
  console.log('ok region mapping');
}

function testServiceTypeMapping() {
  assert.deepStrictEqual(parseOssCustomerType('Retail (idPlAy)'), { category: 'Retail', name: 'idPlAy' });
  assert.deepStrictEqual(parseOssCustomerType('B2B (PT Contoh Induk)'), { category: 'B2B', name: 'PT Contoh Induk' });
  assert.deepStrictEqual(parseOssCustomerType(''), { category: '', name: '' });

  const master = new Map([
    ['internet', { id: 'uuid-internet', name: 'Internet' }],
    ['metro ethernet', { id: 'uuid-metro', name: 'Metro Ethernet' }],
  ]);
  const typeMap = loadServiceTypeMap();
  assert.deepStrictEqual(resolveOssServiceType('Retail (idPlAy)', master, typeMap), {
    serviceTypeId: 'uuid-internet', serviceTypeName: 'Internet', ossCategory: 'Retail', ossProvider: 'idPlAy',
  });
  assert.deepStrictEqual(resolveOssServiceType('B2B (PT X)', master, typeMap), {
    serviceTypeId: 'uuid-metro', serviceTypeName: 'Metro Ethernet', ossCategory: 'B2B', ossProvider: 'PT X',
  });
  // Unknown category -> unresolved (id null) but category/provider still reported.
  assert.deepStrictEqual(resolveOssServiceType('Reseller (Y)', master, typeMap), {
    serviceTypeId: null, serviceTypeName: null, ossCategory: 'Reseller', ossProvider: 'Y',
  });
  console.log('ok service type mapping');
}

function testRegionAliasesFromMasterData() {
  // Alias tersimpan di regions.custom_fields -> menimpa default.
  const dbAliases = regionAliasesFromRegionRows([
    { region_name: 'Kalimantan', custom_fields: { oss_region_aliases: ['KALIMANTAN', ' balikpapan '] } },
    { region_name: 'NoAlias', custom_fields: {} },
    { region_name: 'BadAlias', custom_fields: { oss_region_aliases: 'bukan-array' } },
  ]);
  assert.deepStrictEqual(dbAliases, { KALIMANTAN: 'Kalimantan', BALIKPAPAN: 'Kalimantan' });

  const aliases = loadRegionAliases(dbAliases);
  const regionMap = new Map([['kalimantan', 'uuid-kalimantan']]);
  assert.deepStrictEqual(resolveOssRegion('balikpapan', regionMap, aliases), { regionId: 'uuid-kalimantan', targetName: 'Kalimantan' });
  console.log('ok region aliases from master data');
}

function testItemMapping() {
  const item = {
    cid: '16115202',
    status: 'CREATED',
    customer_name: 'Muh. Ikram',
    customer_type: 'Retail (idPlAy)',
    region: 'BAHODOPI',
    pop_name: '',
    contract_end: '',
    address: {
      address: 'Jl. Sudirman No. 1',
      zipcode: '10220',
      province: 'DKI Jakarta',
      city: 'Jakarta Pusat',
      latitude: '-6.200000',
      longitude: '106.816666',
    },
  };
  const row = mapOssItem(item);
  assert.strictEqual(row.customer_number, '16115202');
  assert.strictEqual(row.customer_name, 'Muh. Ikram');
  assert.strictEqual(row.status, 'prospect');
  assert.strictEqual(row.service_type, 'Retail (idPlAy)');
  assert.strictEqual(row.region_alias, 'BAHODOPI');
  assert.strictEqual(row.pop_name, null);
  assert.strictEqual(row.address, 'Jl. Sudirman No. 1');
  assert.strictEqual(row.latitude, -6.2);
  assert.strictEqual(row.longitude, 106.816666);
  assert.strictEqual(row.contract_end, null);
  assert.deepStrictEqual(row.oss_raw.address.zipcode, '10220');
  console.log('ok item mapping');
}

function testItemMappingInvalidCoords() {
  const row = mapOssItem({ cid: '1', customer_name: 'X', status: 'ACTIVE', region: 'BALI', address: { latitude: 'abc', longitude: '' } });
  assert.strictEqual(row.latitude, null);
  assert.strictEqual(row.longitude, null);

  // Missing decimal point -> repaired by scale, accepted only inside Indonesia.
  const scaled = mapOssItem({
    cid: '2', customer_name: 'Y', status: 'ACTIVE', region: 'BALI',
    address: { latitude: '-7330276.0', longitude: '110421700' },
  });
  assert.ok(Math.abs(scaled.latitude - -7.330276) < 1e-6);
  assert.ok(Math.abs(scaled.longitude - 110.4217) < 1e-6);
  assert.strictEqual(scaled.oss_raw.coordinates_auto_fixed, true);

  // Swapped lat/lon.
  const swapped = mapOssItem({
    cid: '3', customer_name: 'Z', status: 'ACTIVE', region: 'BALI',
    address: { latitude: '110.4', longitude: '-7.3' },
  });
  assert.strictEqual(swapped.latitude, -7.3);
  assert.strictEqual(swapped.longitude, 110.4);

  // Combined "lat lon" string fills the missing counterpart.
  const combined = mapOssItem({
    cid: '4', customer_name: 'W', status: 'ACTIVE', region: 'BALI',
    address: { latitude: '-7.201369 107.886785', longitude: '' },
  });
  assert.strictEqual(combined.latitude, -7.201369);
  assert.strictEqual(combined.longitude, 107.886785);

  // Unrepairable (outside Indonesia after every scale) -> null, never overflow.
  const hopeless = mapOssItem({
    cid: '5', customer_name: 'V', status: 'ACTIVE', region: 'BALI',
    address: { latitude: '5000000000', longitude: '2112.217839' },
  });
  assert.strictEqual(hopeless.latitude, null);
  assert.strictEqual(hopeless.longitude, null);
  console.log('ok invalid coordinate handling');
}

testStatusMapping();
testRegionMapping();
testRegionAliasesFromMasterData();
testServiceTypeMapping();
testItemMapping();
testItemMappingInvalidCoords();

console.log('\nAll offline mapping tests passed.');

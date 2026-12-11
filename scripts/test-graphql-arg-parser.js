#!/usr/bin/env node
// Self-check for the GraphQL argument parser in src/config/hasura.js.
// Regression: a where clause with `_or` (or two fields on one line) used to
// fail JSON parsing and silently drop every filter, returning the whole table.
const assert = require('assert');
const { parseGraphQLArguments } = require('../src/config/hasura');

// 1. Single clause.
assert.deepStrictEqual(
  parseGraphQLArguments('where: { entity_id: { _eq: $e } }', { e: 'uuid-1' }),
  { where: { entity_id: { _eq: 'uuid-1' } } },
);

// 2. Two clauses on one line (the shape that used to break).
assert.deepStrictEqual(
  parseGraphQLArguments('where: { entity_id: { _eq: $e } region_id: { _in: $r } }', { e: 'uuid-1', r: ['uuid-2'] }),
  { where: { entity_id: { _eq: 'uuid-1' }, region_id: { _in: ['uuid-2'] } } },
);

// 3. `_or` array of objects (added by the approved-history query).
assert.deepStrictEqual(
  parseGraphQLArguments(
    'where: { entity_id: { _eq: $e } _or: [ { submitted_by_user_id: { _eq: $u } } { current_status: { _eq: "validated" } } ] }',
    { e: 'uuid-1', u: 'user-1' },
  ),
  {
    where: {
      entity_id: { _eq: 'uuid-1' },
      _or: [{ submitted_by_user_id: { _eq: 'user-1' } }, { current_status: { _eq: 'validated' } }],
    },
  },
);

// 4. `_and` + `_in` + nested arrays, newline-separated like the real queries.
assert.deepStrictEqual(
  parseGraphQLArguments(
    `where: {
      _and: [
        { entity_type: { _eq: "device" } }
        { current_status: { _in: ["ongoing_validated", "pending_async"] } }
      ]
    }`,
    {},
  ),
  {
    where: {
      _and: [
        { entity_type: { _eq: 'device' } },
        { current_status: { _in: ['ongoing_validated', 'pending_async'] } },
      ],
    },
  },
);

// 5. order_by with bare enum values and limit as a number.
assert.deepStrictEqual(
  parseGraphQLArguments('order_by: [{ updated_at: desc }] limit: 5', {}),
  { order_by: [{ updated_at: 'desc' }], limit: 5 },
);

// 6. Booleans, null, negative and decimal literals.
assert.deepStrictEqual(
  parseGraphQLArguments('a: true b: false c: null d: -12.5', {}),
  { a: true, b: false, c: null, d: -12.5 },
);

console.log('parseGraphQLArguments self-check: PASS (6 cases)');

const { query } = require('./db');

function isUuidLike(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
}

function sqlQuote(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (typeof val === 'object') return `'${String(JSON.stringify(val)).replace(/'/g, "''")}'::jsonb`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

const JSON_COLUMN_KEYS = new Set([
  'image_attachments',
  'options',
  'evidence_attachments',
  'custom_fields',
  'specifications',
  'support_doc',
  'metadata',
  'path_geojson',
  'splice_info',
  'mapping_config',
  'summary',
  'row_data',
  'tray_config',
  'specification_schema',
  'specification_template',
  'checklist',
  'payload_snapshot',
  'field_inspection',
]);

const TEXT_ARRAY_KEYS = new Set(['tags', 'default_tags']);

function prepareSqlParam(key, val) {
  if (val === undefined) return null;

  if (TEXT_ARRAY_KEYS.has(key)) {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string' && val.trim() !== '') {
      if (val.startsWith('{') && val.endsWith('}')) {
        return val.slice(1, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
      }
      return val.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return [];
  }

  const jsonArrayKeys = new Set(['image_attachments', 'options', 'evidence_attachments']);
  const jsonObjectKeys = new Set([
    'custom_fields',
    'specifications',
    'support_doc',
    'metadata',
    'path_geojson',
    'splice_info',
    'mapping_config',
    'summary',
    'row_data',
    'tray_config',
    'specification_schema',
    'specification_template',
    'checklist',
    'payload_snapshot',
    'field_inspection',
  ]);

  if (jsonArrayKeys.has(key)) {
    if (val === null || val === undefined || val === '') return '[]';
    return typeof val === 'string' ? val : JSON.stringify(val);
  }

  if (jsonObjectKeys.has(key)) {
    if (val === null || val === undefined || val === '') return '{}';
    return typeof val === 'string' ? val : JSON.stringify(val);
  }

  if (val !== null && typeof val === 'object' && !(val instanceof Date) && !Buffer.isBuffer(val)) {
    return JSON.stringify(val);
  }

  return val;
}

function parseWhereCondition(table, whereObj, params = []) {
  if (!whereObj || typeof whereObj !== 'object') return { sql: 'TRUE', params };
  const clauses = [];

  for (const [key, expr] of Object.entries(whereObj)) {
    if (key === '_and' && Array.isArray(expr)) {
      const andParts = expr.map((item) => {
        const sub = parseWhereCondition(table, item, params);
        return `(${sub.sql})`;
      });
      if (andParts.length) clauses.push(`(${andParts.join(' AND ')})`);
    } else if (key === '_or' && Array.isArray(expr)) {
      const orParts = expr.map((item) => {
        const sub = parseWhereCondition(table, item, params);
        return `(${sub.sql})`;
      });
      if (orParts.length) clauses.push(`(${orParts.join(' OR ')})`);
    } else if (expr && typeof expr === 'object' && !Array.isArray(expr)) {
      for (const [op, val] of Object.entries(expr)) {
        if (op === '_eq') {
          if (val === null) {
            clauses.push(`"${key}" IS NULL`);
          } else {
            params.push(val);
            clauses.push(`"${key}" = $${params.length}`);
          }
        } else if (op === '_neq') {
          if (val === null) {
            clauses.push(`"${key}" IS NOT NULL`);
          } else {
            params.push(val);
            clauses.push(`("${key}" IS NULL OR "${key}" != $${params.length})`);
          }
        } else if (op === '_in') {
          const list = Array.isArray(val) ? val : [];
          if (!list.length) {
            clauses.push('1 = 0');
          } else {
            params.push(list);
            clauses.push(`"${key}" = ANY($${params.length})`);
          }
        } else if (op === '_nin') {
          const list = Array.isArray(val) ? val : [];
          if (list.length) {
            params.push(list);
            clauses.push(`NOT ("${key}" = ANY($${params.length}))`);
          }
        } else if (op === '_is_null') {
          clauses.push(val ? `"${key}" IS NULL` : `"${key}" IS NOT NULL`);
        } else if (op === '_gte') {
          params.push(val);
          clauses.push(`"${key}" >= $${params.length}`);
        } else if (op === '_lte') {
          params.push(val);
          clauses.push(`"${key}" <= $${params.length}`);
        } else if (op === '_gt') {
          params.push(val);
          clauses.push(`"${key}" > $${params.length}`);
        } else if (op === '_lt') {
          params.push(val);
          clauses.push(`"${key}" < $${params.length}`);
        } else if (op === '_ilike') {
          params.push(val);
          clauses.push(`"${key}"::text ILIKE $${params.length}`);
        } else if (op === '_like') {
          params.push(val);
          clauses.push(`"${key}"::text LIKE $${params.length}`);
        }
      }
    } else {
      if (expr === null) {
        clauses.push(`"${key}" IS NULL`);
      } else {
        params.push(expr);
        clauses.push(`"${key}" = $${params.length}`);
      }
    }
  }

  return {
    sql: clauses.length ? clauses.join(' AND ') : 'TRUE',
    params,
  };
}

// Minimal recursive-descent parser for GraphQL argument literals.
// Replaces an earlier regex-to-JSON hack that silently dropped the whole
// `where` clause whenever it could not parse it (e.g. `_or: [{...} {...}]`
// or two fields on one line), which made filtered queries return every row.
function parseGraphQLArguments(argStr, variables = {}) {
  const str = argStr || '';
  let i = 0;

  const skipSeparators = () => {
    while (i < str.length && /[\s,]/.test(str[i])) i++;
  };

  const parseValue = () => {
    skipSeparators();
    const char = str[i];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '$') {
      const match = /^\$([a-zA-Z0-9_]+)/.exec(str.slice(i));
      if (!match) throw new Error(`Invalid variable at position ${i}`);
      i += match[0].length;
      return variables[match[1]];
    }
    if (char === '"' || char === "'") {
      const quote = char;
      i++;
      let value = '';
      while (i < str.length && str[i] !== quote) {
        if (str[i] === '\\' && i + 1 < str.length) {
          value += str[i + 1];
          i += 2;
        } else {
          value += str[i++];
        }
      }
      i++;
      return value;
    }
    const literal = /^(true|false|null|-?[0-9]+(?:\.[0-9]+)?)/.exec(str.slice(i));
    if (literal) {
      i += literal[0].length;
      if (literal[0] === 'true') return true;
      if (literal[0] === 'false') return false;
      if (literal[0] === 'null') return null;
      return Number(literal[0]);
    }
    // Bare enum values (asc, desc, desc_nulls_last, ...) stay strings.
    const enumMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(str.slice(i));
    if (enumMatch) {
      i += enumMatch[0].length;
      return enumMatch[0];
    }
    throw new Error(`Unexpected token at position ${i}: ${str.slice(i, i + 20)}`);
  };

  const parseObject = () => {
    i++; // consume '{'
    const obj = {};
    for (;;) {
      skipSeparators();
      if (i >= str.length) throw new Error('Unterminated object in GraphQL arguments');
      if (str[i] === '}') {
        i++;
        return obj;
      }
      const keyMatch = /^([a-zA-Z0-9_]+)\s*:/.exec(str.slice(i));
      if (!keyMatch) throw new Error(`Expected key at position ${i}: ${str.slice(i, i + 20)}`);
      i += keyMatch[0].length;
      obj[keyMatch[1]] = parseValue();
    }
  };

  const parseArray = () => {
    i++; // consume '['
    const arr = [];
    for (;;) {
      skipSeparators();
      if (i >= str.length) throw new Error('Unterminated array in GraphQL arguments');
      if (str[i] === ']') {
        i++;
        return arr;
      }
      arr.push(parseValue());
    }
  };

  const args = {};
  for (;;) {
    skipSeparators();
    if (i >= str.length) break;
    const keyMatch = /^([a-zA-Z0-9_]+)\s*:/.exec(str.slice(i));
    if (!keyMatch) break;
    i += keyMatch[0].length;
    args[keyMatch[1]] = parseValue();
  }
  return args;
}

async function executeHasura(queryStr, variables = {}) {
  const cleanStr = queryStr.replace(/#.*$/gm, '').trim();

  const isMutation = /^\s*mutation/i.test(cleanStr);
  const isQuery = /^\s*query/i.test(cleanStr) || !isMutation;

  const bodyStart = cleanStr.indexOf('{');
  const bodyEnd = cleanStr.lastIndexOf('}');
  if (bodyStart === -1 || bodyEnd === -1) {
    return {};
  }
  const body = cleanStr.substring(bodyStart + 1, bodyEnd).trim();

  const fieldMatches = [];
  let depth = 0;
  let currentField = '';
  let inArgs = false;

  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === '(') inArgs = true;
    if (char === ')') inArgs = false;
    if (char === '{' && !inArgs) depth++;
    if (char === '}' && !inArgs) depth--;

    if (depth === 0 && !inArgs && (char === '\n' || char === '\r' || (char === ' ' && currentField.endsWith('}')))) {
      if (currentField.trim()) {
        fieldMatches.push(currentField.trim());
        currentField = '';
      }
    } else {
      currentField += char;
    }
  }
  if (currentField.trim()) {
    fieldMatches.push(currentField.trim());
  }

  const responseData = {};

  for (const rawFieldBlock of fieldMatches) {
    const match = /^(?:([a-zA-Z0-9_]+)\s*:\s*)?([a-zA-Z0-9_]+)(?:\s*\(([\s\S]*?)\))?/.exec(rawFieldBlock);
    if (!match) continue;

    const [, alias, rootField, argString] = match;
    const keyName = alias || rootField;

    let args = {};
    if (argString) {
      args = parseGraphQLArguments(argString, variables);
    }

    Object.keys(variables).forEach((vKey) => {
      if (args[vKey] === undefined) {
        args[vKey] = variables[vKey];
      }
    });

    if (rootField.endsWith('_by_pk')) {
      const table = rootField.replace('_by_pk', '').replace(/^(insert_|update_|delete_)/, '');
      const isInsert = rootField.startsWith('insert_');
      const isUpdate = rootField.startsWith('update_');
      const isDelete = rootField.startsWith('delete_');

      let id = args.id || args.pk_columns?.id || variables.id || variables.pk_columns?.id;

      if (isDelete && id) {
        const res = await query(`DELETE FROM public."${table}" WHERE id = $1 RETURNING *`, [id]);
        responseData[keyName] = res.rows[0] || null;
      } else if (isUpdate && id) {
        const setObj = args._set || args.set || variables.set || variables._set || {};
        const entries = Object.entries(setObj).filter(([k]) => k !== 'id' && k !== 'updated_at');
        if (!entries.length) {
          const res = await query(`UPDATE public."${table}" SET updated_at = NOW() WHERE id = $1 RETURNING *`, [id]);
          responseData[keyName] = res.rows[0] || null;
        } else {
          const setClauses = entries.map(([k], idx) => JSON_COLUMN_KEYS.has(k) ? `"${k}" = $${idx + 2}::jsonb` : TEXT_ARRAY_KEYS.has(k) ? `"${k}" = $${idx + 2}::text[]` : `"${k}" = $${idx + 2}`).join(', ');
          const params = [id, ...entries.map(([k, v]) => prepareSqlParam(k, v))];
          const res = await query(`UPDATE public."${table}" SET ${setClauses}, updated_at = NOW() WHERE id = $1 RETURNING *`, params);
          responseData[keyName] = res.rows[0] || null;
        }
      } else {
        const res = await query(`SELECT * FROM public."${table}" WHERE id = $1 LIMIT 1`, [id]);
        responseData[keyName] = res.rows[0] || null;
      }
    } else if (rootField.endsWith('_aggregate')) {
      const table = rootField.replace('_aggregate', '');
      const whereObj = args.where || variables.where || {};
      const { sql: whereSql, params } = parseWhereCondition(table, whereObj, []);

      const countRes = await query(`SELECT count(*)::int as count FROM public."${table}" WHERE ${whereSql}`, params);
      responseData[keyName] = {
        aggregate: {
          count: Number(countRes.rows[0]?.count || 0),
        },
      };
    } else if (rootField.startsWith('insert_')) {
      const table = rootField.replace('insert_', '').replace(/_one$/, '');
      const isOne = rootField.endsWith('_one');
      const rawObjects = args.objects || (args.object ? [args.object] : variables.objects || (variables.object ? [variables.object] : []));
      const objects = Array.isArray(rawObjects) ? rawObjects : [rawObjects];

      if (!objects.length) {
        responseData[keyName] = isOne ? null : { affected_rows: 0, returning: [] };
        continue;
      }

      const insertedRows = [];
      for (const obj of objects) {
        if (!obj || typeof obj !== 'object') continue;
        const keys = Object.keys(obj);
        const cols = keys.map((k) => `"${k}"`).join(', ');
        const placeholders = keys.map((_, idx) => `$${idx + 1}`).join(', ');
        const values = keys.map((k) => prepareSqlParam(k, obj[k]));

        const onConflict = args.on_conflict || variables.on_conflict;
        let conflictSql = '';
        if (onConflict && onConflict.update_columns?.length) {
          const updateCols = onConflict.update_columns.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ');
          conflictSql = `ON CONFLICT DO UPDATE SET ${updateCols}`;
        } else if (onConflict) {
          conflictSql = 'ON CONFLICT DO NOTHING';
        }

        const res = await query(`INSERT INTO public."${table}" (${cols}) VALUES (${placeholders}) ${conflictSql} RETURNING *`, values);
        if (res.rows[0]) insertedRows.push(res.rows[0]);
      }

      if (isOne) {
        responseData[keyName] = insertedRows[0] || null;
      } else {
        responseData[keyName] = {
          affected_rows: insertedRows.length,
          returning: insertedRows,
        };
      }
    } else if (rootField.startsWith('update_')) {
      const table = rootField.replace('update_', '');
      const whereObj = args.where || variables.where || {};
      const setObj = args._set || args.set || variables._set || variables.set || {};
      const { sql: whereSql, params } = parseWhereCondition(table, whereObj, []);

      const setEntries = Object.entries(setObj).filter(([k]) => k !== 'id' && k !== 'updated_at');
      if (!setEntries.length) {
        const res = await query(`UPDATE public."${table}" SET updated_at = NOW() WHERE ${whereSql} RETURNING *`, params);
        responseData[keyName] = { affected_rows: res.rows.length, returning: res.rows };
      } else {
        const setClauses = setEntries.map(([k], idx) => JSON_COLUMN_KEYS.has(k) ? `"${k}" = $${params.length + idx + 1}::jsonb` : TEXT_ARRAY_KEYS.has(k) ? `"${k}" = $${params.length + idx + 1}::text[]` : `"${k}" = $${params.length + idx + 1}`).join(', ');
        const allParams = [...params, ...setEntries.map(([k, v]) => prepareSqlParam(k, v))];

        const res = await query(`UPDATE public."${table}" SET ${setClauses}, updated_at = NOW() WHERE ${whereSql} RETURNING *`, allParams);
        responseData[keyName] = {
          affected_rows: res.rows.length,
          returning: res.rows,
        };
      }
    } else if (rootField.startsWith('delete_')) {
      const table = rootField.replace('delete_', '');
      const whereObj = args.where || variables.where || {};
      const { sql: whereSql, params } = parseWhereCondition(table, whereObj, []);

      const res = await query(`DELETE FROM public."${table}" WHERE ${whereSql} RETURNING *`, params);
      responseData[keyName] = {
        affected_rows: res.rows.length,
        returning: res.rows,
      };
    } else {
      const table = rootField;
      const whereObj = args.where || variables.where || {};
      const { sql: whereSql, params } = parseWhereCondition(table, whereObj, []);

      let limitSql = '';
      if (args.limit || variables.limit) {
        limitSql = ` LIMIT ${Number(args.limit || variables.limit)}`;
      }

      let orderSql = '';
      if (args.order_by || variables.order_by) {
        const rawOrder = args.order_by || variables.order_by;
        const orders = Array.isArray(rawOrder) ? rawOrder : [rawOrder];
        const orderParts = [];
        orders.forEach((o) => {
          if (o && typeof o === 'object') {
            Object.entries(o).forEach(([col, dir]) => {
              const cleanDir = String(dir || 'asc').toLowerCase().includes('desc') ? 'DESC' : 'ASC';
              orderParts.push(`"${col}" ${cleanDir}`);
            });
          }
        });
        if (orderParts.length) orderSql = ` ORDER BY ${orderParts.join(', ')}`;
      }

      const res = await query(`SELECT * FROM public."${table}" WHERE ${whereSql}${orderSql}${limitSql}`, params);
      responseData[keyName] = res.rows;
    }
  }

  return responseData;
}

async function executeHasuraMetadata() {
  return { status: 'ok' };
}

async function executeHasuraSql(sql) {
  const res = await query(sql);
  if (!res.fields || res.fields.length === 0) {
    return { result_type: 'CommandOk', result: null };
  }
  const headers = res.fields.map((f) => f.name);
  const rows = res.rows.map((row) =>
    headers.map((h) => {
      const val = row[h];
      if (val === null || val === undefined) return null;
      if (typeof val === 'object') return JSON.stringify(val);
      return String(val);
    })
  );
  return {
    result_type: 'TuplesOk',
    result: [headers, ...rows],
  };
}

async function ensureHasuraTableTracked() {
  return true;
}

module.exports = {
  hasuraClient: null,
  parseGraphQLArguments,
  executeHasura,
  executeHasuraMetadata,
  executeHasuraSql,
  ensureHasuraTableTracked,
};
